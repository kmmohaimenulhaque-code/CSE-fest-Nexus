import { createServer } from "../src/server.js";
// real parser (no stub) for RULES_UPDATE etc.
let failures = 0, checks = 0;
function ok(cond, label, extra="") { checks++; if(!cond){failures++; console.log("FAIL",label,extra);} else console.log("ok",label); }
const cust=(id,over={})=>({id,segment:"GENERAL",age_band:"26-35",account_age_days:1000,last_active_days:1,avg_monthly_out:10000,home_geo:"Dhaka",...over});
const HOLD_BIG={version:"T",default:{decision:"APPROVE",reason:"NONE"},rules:[{id:"R-H",priority:10,enabled:true,text:"If the amount is at least 10000 Taka, hold it as mule activity, and keep checking the rest."}]};
const NO_RULES={version:"T",default:{decision:"APPROVE",reason:"NONE"},rules:[]};

async function night({rules=NO_RULES,cap=5,gap=120,accounts}={}) {
  const server=createServer(); await new Promise(r=>server.listen(0,r));
  const base=`http://127.0.0.1:${server.address().port}`;
  const sid="S-"+Math.random().toString(36).slice(2,9);
  let seq=0;
  const post=async(ev)=>{const r=await fetch(base+"/decide",{method:"POST",headers:{"Content-Type":"application/json"},body:typeof ev==="string"?ev:JSON.stringify(ev)});return{status:r.status,body:await r.json()};};
  const ev=(type,fields={},ts)=>({session_id:sid,seq:++seq,type,ts:ts||"2026-12-10T23:00:00+06:00",received_at:"2026-12-10T23:59:00+06:00",...fields});
  const start=await post(ev("SESSION_START",{config:{night_start:"2026-12-10T22:00:00+06:00",night_end:"2026-12-11T04:00:00+06:00",hold_capacity_per_hour:cap,gap_timeout_ms:gap,accounts:accounts||[{account_id:"A-1",customer_id:"C-1",balance:100000},{account_id:"A-2",customer_id:"C-2",balance:5000}],rules}}));
  ok(start.status===200,"session start",JSON.stringify(start));
  const transfer=(amount,over={},ts)=>ev("TRANSFER",{customer:cust("C-1"),account_id:"A-1",amount,rail:"NPSB",device_id:"D-1",geo:"Dhaka",counterparty:{account_id:"X-9",bank:"B",name:"N",first_seen:null},...over},ts);
  return {server,post,ev,transfer,sid,get seq(){return seq},setSeq(n){seq=n}};
}

// 1. rush 30 concurrent, balance 100000, each 10000, seq order decides: first 10 approve, rest insufficient, never negative
{
  const n=await night({});
  const evs=[]; for(let i=0;i<30;i++) evs.push(n.transfer(10000,{},`2026-12-10T23:0${i%10}:00+06:00`));
  // deliver shuffled concurrently
  const shuffled=[...evs].reverse();
  const res=await Promise.all(shuffled.map(e=>n.post(e)));
  const bySeq=new Map(shuffled.map((e,i)=>[e.seq,res[i]]));
  let good=true; for(let s=2;s<=31;s++){const r=bySeq.get(s); const expApprove=s<=11;
    if(expApprove && !(r.body.decision==="APPROVE"&&r.body.balance_after===100000-(s-1)*10000)) good=false;
    if(!expApprove && !(r.body.decision==="DECLINE"&&r.body.reason_codes[0]==="INSUFFICIENT_FUNDS"&&r.body.balance_after===0)) good=false;}
  ok(good,"rush30 seq-order balance",JSON.stringify([...bySeq.values()].map(r=>r.body.decision+":"+r.body.balance_after)));
  n.server.close();
}
// 2. multiple sessions concurrent isolation (same seqs, diff balances/rules)
{
  const a=await night({}); const b=await night({rules:HOLD_BIG});
  const [ra,rb]=await Promise.all([a.post(a.transfer(20000)),b.post(b.transfer(20000))]);
  ok(ra.body.decision==="APPROVE"&&ra.body.balance_after===80000,"iso A approve",JSON.stringify(ra.body));
  ok(rb.body.decision==="HOLD"&&rb.body.balance_after===80000,"iso B hold",JSON.stringify(rb.body));
  a.server.close();b.server.close();
}
// 3. out-of-order wave >2 (send 6,5,4,3,2), amounts drain in seq order
{
  const n=await night({});
  const evs=[n.transfer(60000),n.transfer(30000),n.transfer(20000),n.transfer(5000),n.transfer(5000)]; // seq2..6
  const res=await Promise.all([...evs].reverse().map(e=>n.post(e)));
  const bySeq=new Map([...evs].reverse().map((e,i)=>[e.seq,res[i].body]));
  ok(bySeq.get(2).balance_after===40000&&bySeq.get(3).balance_after===10000&&bySeq.get(4).decision==="DECLINE"&&bySeq.get(5).balance_after===5000&&bySeq.get(6).balance_after===0,"ooo wave5 order",JSON.stringify([...bySeq.entries()]));
  n.server.close();
}
// 4. dropped seq, gap timeout, late stale; duplicate during buffering; mismatch during buffering
{
  const n=await night({gap:150});
  const e3=n.transfer(1000); e3.seq=3; n.setSeq(3);
  const p1=n.post(e3); const p2=n.post({...e3}); // duplicate while buffered (seq2 missing)
  const mismatch=await n.post({...e3,amount:2000});
  ok(mismatch.status===409&&mismatch.body.error==="PAYLOAD_MISMATCH","mismatch during buffering",JSON.stringify(mismatch));
  const [r1,r2]=await Promise.all([p1,p2]);
  ok(r1.body.decision==="APPROVE"&&JSON.stringify(r1)===JSON.stringify(r2),"dup during buffering same + gap skip",JSON.stringify([r1,r2]));
  const late=n.transfer(1000); late.seq=2;
  const stale=await n.post(late);
  ok(stale.status===409&&stale.body.error==="STALE_SEQ","late dropped stale",JSON.stringify(stale));
  n.server.close();
}
// 5. RULES_UPDATE mid-night reading old history (failed logins before update)
{
  const n=await night({});
  for(let i=0;i<2;i++) await n.post(n.ev("LOGIN",{customer:cust("C-1"),device_id:"D-1",geo:"Dhaka",success:false},`2026-12-10T23:0${i}:00+06:00`));
  const upd=await n.post(n.ev("RULES_UPDATE",{rules:{version:"R2",default:{decision:"APPROVE",reason:"NONE"},rules:[{id:"R-F",priority:10,enabled:true,text:"If the customer has failed to log in 2 or more times in the 45 minutes before this event, hold it as an account takeover, and keep checking the rest."}]}}));
  ok(upd.status===200,"rules update ack");
  const r=await n.post(n.transfer(1000,{},"2026-12-10T23:10:00+06:00"));
  ok(r.body.decision==="HOLD"&&r.body.facts["f.failed_logins_45m"]===2,"update reads old history",JSON.stringify(r.body));
  n.server.close();
}
// 6. disabled rules facts excluded; unknown fact rule
{
  const rules={version:"T",default:{decision:"APPROVE",reason:"NONE"},rules:[
    {id:"R-ON",priority:10,enabled:true,text:"If the customer's risk score is 700 or more, decline it as mule activity, and keep checking the rest."},
    {id:"R-OFF",priority:20,enabled:false,text:"If the amount is at least 1 Taka, decline it as card testing, and don't check any further rules."}]};
  const n=await night({rules});
  const r=await n.post(n.transfer(5000));
  ok(r.body.decision==="APPROVE"&&r.body.matched_rules.length===0,"unknown fact never matches, disabled skipped",JSON.stringify(r.body));
  ok(!("event.amount" in (r.body.facts||{})),"disabled facts excluded",JSON.stringify(r.body.facts));
  n.server.close();
}
// 7. hold capacity across Dhaka hour boundary
{
  const n=await night({rules:HOLD_BIG,cap:1});
  const h1=await n.post(n.transfer(20000,{},"2026-12-10T23:59:00+06:00"));
  const h2=await n.post(n.transfer(20000,{},"2026-12-11T00:01:00+06:00"));
  const h3=await n.post(n.transfer(20000,{},"2026-12-11T00:30:00+06:00"));
  ok(h1.body.decision==="HOLD"&&h2.body.decision==="HOLD"&&h3.body.decision==="APPROVE"&&h3.body.reason_codes[0]==="HOLD_CAPACITY_EXCEEDED","hold cap hour boundary",JSON.stringify([h1.body,h2.body,h3.body].map(x=>x.decision)));
  n.server.close();
}
// 8. verdicts: non-hold, already resolved, future, non-money, FRAUD on approved transfer confirms fraud
{
  const rules={version:"T",default:{decision:"APPROVE",reason:"NONE"},rules:[
    {id:"R-H",priority:10,enabled:true,text:"If the amount is at least 10000 Taka, hold it as mule activity, and keep checking the rest."},
    {id:"R-CF",priority:5,enabled:true,text:"If the analysts have confirmed this payee as a fraudster, decline it as mule activity, and keep checking the rest."}]};
  const n=await night({rules});
  const a=await n.post(n.transfer(1000)); // seq2 approve to X-9
  await n.post(n.ev("ANALYST_VERDICT",{ref_seq:2,verdict:"FRAUD"})); // seq3 non-hold, confirms X-9
  const d=await n.post(n.transfer(1000)); // seq4 decline confirmed
  ok(d.body.decision==="DECLINE"&&d.body.balance_after===99000,"FRAUD on approved confirms payee",JSON.stringify(d.body));
  const h=await n.post(n.transfer(20000,{counterparty:{account_id:"X-10",bank:"B",name:"N",first_seen:null}})); // seq5 hold, bal 79000
  ok(h.body.decision==="HOLD"&&h.body.balance_after===79000,"hold2",JSON.stringify(h.body));
  await n.post(n.ev("ANALYST_VERDICT",{ref_seq:5,verdict:"FRAUD"})); // seq6 release -> 99000
  await n.post(n.ev("ANALYST_VERDICT",{ref_seq:5,verdict:"FRAUD"})); // seq7 already resolved, no double release
  await n.post(n.ev("ANALYST_VERDICT",{ref_seq:99,verdict:"FRAUD"})); // seq8 future
  await n.post(n.ev("ANALYST_VERDICT",{ref_seq:3,verdict:"LEGIT"})); // seq9 non-money
  const probe=await n.post(n.transfer(1000,{counterparty:{account_id:"X-11",bank:"B",name:"N",first_seen:null}})); // seq10
  ok(probe.body.balance_after===98000,"verdict no double release / future / non-money",JSON.stringify(probe.body));
  n.server.close();
}
// 9. INTERNAL held then FRAUD: receiver not credited, sender released
{
  const n=await night({rules:HOLD_BIG});
  const h=await n.post(n.transfer(20000,{rail:"INTERNAL",counterparty:{account_id:"A-2",bank:"Byte",name:"Two",first_seen:"2026-01-01"}}));
  ok(h.body.decision==="HOLD"&&h.body.balance_after===80000,"internal hold",JSON.stringify(h.body));
  await n.post(n.ev("ANALYST_VERDICT",{ref_seq:2,verdict:"FRAUD"}));
  const spend=await n.post(n.ev("BILL_PAY",{customer:cust("C-2"),account_id:"A-2",amount:5000,biller_category:"ELECTRICITY"}));
  ok(spend.body.balance_after===0,"internal FRAUD receiver not credited (5000-5000)",JSON.stringify(spend.body));
  const probe=await n.post(n.transfer(1000));
  ok(probe.body.balance_after===99000,"internal FRAUD sender released",JSON.stringify(probe.body));
  n.server.close();
}
// 10. frozen credit-in + validation battery
{
  const rules={version:"T",default:{decision:"APPROVE",reason:"NONE"},rules:[{id:"R-D",priority:10,enabled:true,text:"If the amount is at least 50000 Taka, decline it as an account takeover and freeze the account, and don't check any further rules."}]};
  const n=await night({rules});
  const d=await n.post(n.transfer(60000));
  ok(d.body.decision==="DECLINE"&&d.body.actions.length===1,"freeze decline",JSON.stringify(d.body));
  const cred=await n.post(n.ev("REMITTANCE_IN",{customer:cust("C-1"),account_id:"A-1",amount:7000,source_country:"SA"}));
  ok(cred.body.decision==="APPROVE"&&cred.body.balance_after===107000,"frozen credit-in",JSON.stringify(cred.body));
  // validation: each error code; invalid must not take seq turn
  const baseSeq=n.seq;
  const cases=[];
  const t1=n.transfer(100,{memo:null}); cases.push(["memo null ok",await n.post(t1),409,"ACCOUNT_FROZEN"]); // frozen decline is 200 actually
  n.server.close();
  console.log("note frozen memo-null response",JSON.stringify(cases));
}
{
  const n=await night({});
  const checks2=[];
  const expect=async(label,ev,status,err)=>{const r=await n.post(ev);ok(r.status===status&&(err?r.body.error===err:true),label,JSON.stringify(r));return r;};
  await expect("malformed json","{nope",400,"MALFORMED_JSON");
  await expect("json array","[1,2]",400,"MALFORMED_JSON");
  await expect("json string",'"hi"',400,"MALFORMED_JSON");
  let e=n.transfer(100); delete e.amount; await expect("missing amount",e,400,"MISSING_FIELD");
  e=n.transfer(100); e.amount=null; await expect("null amount",e,400,"MISSING_FIELD");
  e=n.transfer(100); e.amount=0; await expect("zero amount",e,400,"INVALID_FIELD");
  e=n.transfer(100); e.amount=10.5; await expect("float amount",e,400,"INVALID_FIELD");
  e=n.transfer(100); e.amount="100"; await expect("string amount",e,400,"INVALID_FIELD");
  e=n.transfer(100); e.rail="SWIFT"; await expect("unknown rail",e,400,"INVALID_FIELD");
  e=n.transfer(100); e.ts="2026-13-10T23:00:00+06:00"; await expect("bad month ts",e,400,"INVALID_FIELD");
  e=n.transfer(100); e.ts="2026-12-10 23:00:00"; await expect("bad ts format",e,400,"INVALID_FIELD");
  e=n.transfer(100); e.type="WAT"; await expect("unknown type",e,400,"UNKNOWN_TYPE");
  e=n.transfer(100); e.session_id="S-nope"; await expect("unknown session",e,400,"UNKNOWN_SESSION");
  e=n.transfer(100,{account_id:"A-zzz"}); await expect("unknown account",e,400,"UNKNOWN_ACCOUNT");
  e=n.transfer(100,{rail:"INTERNAL",counterparty:{account_id:"A-zzz",bank:"B",name:"N",first_seen:null}}); await expect("unknown internal cp",e,400,"UNKNOWN_ACCOUNT");
  e=n.transfer(100); e.counterparty.first_seen=null; const rNull=await n.post(e);
  ok(rNull.status===200,"first_seen null ok",JSON.stringify(rNull));
  e=n.transfer(100); delete e.counterparty.first_seen; await expect("first_seen absent",e,400,"MISSING_FIELD");
  e=n.transfer(100); e.counterparty.first_seen="10-12-2026"; await expect("first_seen bad date",e,400,"INVALID_FIELD");
  e=n.transfer(100,{memo:123}); await expect("memo wrong type",e,400,"INVALID_FIELD");
  e=n.transfer(100); delete e.memo; const rNoMemo=await n.post(e);
  ok(rNoMemo.status===200,"memo absent ok",JSON.stringify(rNoMemo));
  e=n.transfer(100,{memo:null}); const rMemoNull=await n.post(e);
  ok(rMemoNull.status===200,"memo null ok2",JSON.stringify(rMemoNull));
  e=n.ev("LOGIN",{customer:cust("C-1"),device_id:"D",geo:"Dhaka",success:"yes"}); await expect("success not bool",e,400,"INVALID_FIELD");
  e=n.ev("ANALYST_VERDICT",{ref_seq:2,verdict:"MAYBE"}); await expect("bad verdict",e,400,"INVALID_FIELD");
  e=n.transfer(100); e.customer.segment="VIP"; await expect("bad segment",e,400,"INVALID_FIELD");
  e=n.transfer(100); e.seq=0; await expect("seq 0",e,400,"INVALID_FIELD");
  e=n.transfer(100); delete e.received_at; await expect("missing received_at",e,400,"MISSING_FIELD");
  n.server.close();
}
console.log(`\n${checks-failures}/${checks} checks passed, ${failures} failures`);
process.exit(failures?1:0);
