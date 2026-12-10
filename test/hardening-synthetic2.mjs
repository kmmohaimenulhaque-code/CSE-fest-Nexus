import { createServer } from "../src/server.js";
let failures=0,checks=0;
const ok=(c,l,x="")=>{checks++;if(!c){failures++;console.log("FAIL",l,x);}else console.log("ok",l);};
const cust=(id,over={})=>({id,segment:"GENERAL",age_band:"26-35",account_age_days:1000,last_active_days:1,avg_monthly_out:10000,home_geo:"Dhaka",...over});
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
async function night({rules,cap=5,gap=200,accounts}={}) {
  const server=createServer(); await new Promise(r=>server.listen(0,r));
  const base=`http://127.0.0.1:${server.address().port}`;
  const sid="S-"+Math.random().toString(36).slice(2,9); let seq=0;
  const post=async(ev)=>{const r=await fetch(base+"/decide",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(ev)});return{status:r.status,body:await r.json()};};
  const ev=(type,fields={},ts)=>({session_id:sid,seq:++seq,type,ts:ts||"2026-12-10T23:00:00+06:00",received_at:"2026-12-10T23:59:00+06:00",...fields});
  const startEv=ev("SESSION_START",{config:{night_start:"2026-12-10T22:00:00+06:00",night_end:"2026-12-11T04:00:00+06:00",hold_capacity_per_hour:cap,gap_timeout_ms:gap,accounts:accounts||[{account_id:"A-1",customer_id:"C-1",balance:100000},{account_id:"A-2",customer_id:"C-2",balance:5000}],rules:rules||{version:"T",default:{decision:"APPROVE",reason:"NONE"},rules:[]}}});
  const start=await post(startEv);
  const transfer=(amount,over={},ts)=>ev("TRANSFER",{customer:cust("C-1"),account_id:"A-1",amount,rail:"NPSB",device_id:"D-1",geo:"Dhaka",counterparty:{account_id:"X-9",bank:"B",name:"N",first_seen:null},...over},ts);
  return {server,post,ev,transfer,start,startEv,sid,setSeq(n){seq=n},get seq(){return seq}};
}
// gap timer regression: gap2 filled, then gap4 must get full timeout
{
  const n=await night({gap:250});
  const login=(seq)=>({session_id:n.sid,seq,type:"LOGIN",ts:"2026-12-10T23:00:00+06:00",received_at:"2026-12-10T23:59:00+06:00",customer:cust("C-1"),device_id:"D",geo:"Dhaka",success:true});
  const p3=n.post(login(3));            // gap at 2, timer armed
  await sleep(60);
  const r2=await n.post(login(2));      // fills, drains 3
  await p3;
  const p5=n.post(login(5));            // gap at 4, needs full 250ms
  await sleep(160);                     // old timer would have fired by now (60+160<250? old armed at t0 fires t0+250; now t0+220)
  const r4=await n.post(login(4));      // arrives within its window
  const r5=await p5;
  ok(r2.body.decision==="ACK"&&r4.body.decision==="ACK"&&r5.body.decision==="ACK","gap timer re-arms for later gap",JSON.stringify([r2,r4,r5]));
  n.server.close();
}
// 422 RULES_UPDATE: takes turn, previous stays, duplicate same 422
{
  const rules={version:"T",default:{decision:"APPROVE",reason:"NONE"},rules:[{id:"R-H",priority:10,enabled:true,text:"If the amount is at least 10000 Taka, hold it as mule activity, and keep checking the rest."}]};
  const n=await night({rules});
  const bad=n.ev("RULES_UPDATE",{rules:{version:"X",default:{decision:"APPROVE",reason:"NONE"},rules:[{id:"R-Z",priority:1,enabled:true,text:"Something entirely unparseable happened."}]}});
  const r=await n.post(bad);
  ok(r.status===422&&r.body.error==="COMPILATION_FAILED","422 rules update",JSON.stringify(r));
  const dup=await n.post(bad);
  ok(dup.status===422,"422 duplicate same",JSON.stringify(dup));
  const t=await n.post(n.transfer(20000));
  ok(t.body.decision==="HOLD","previous ruleset stays after 422",JSON.stringify(t.body));
  n.server.close();
}
// 422 SESSION_START: default applies
{
  const rules={version:"T",default:{decision:"HOLD",reason:"MULE_ACTIVITY"},rules:[{id:"R-Z",priority:1,enabled:true,text:"Gobbledygook."}]};
  const n=await night({rules});
  ok(n.start.status===422,"422 session start",JSON.stringify(n.start));
  const t=await n.post(n.transfer(1000));
  ok(t.body.decision==="HOLD"&&t.body.reason_codes[0]==="MULE_ACTIVITY","default after failed start",JSON.stringify(t.body));
  n.server.close();
}
// feature window boundaries inclusive, mins floor, first_seen_days, pct floor, missing facts
{
  const rules={version:"T",default:{decision:"APPROVE",reason:"NONE"},rules:[{id:"R",priority:10,enabled:true,text:"If all of these: the number of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 10 minutes before this event is at least 0; the minutes since the SIM swap is at least 0; the customer first paid this payee 0 days ago or more; the amount as a percentage of the customer's average monthly outgoing amount is at least 0, then approve it with no fraud reason, and keep checking the rest."}]};
  const n=await night({rules});
  await n.post(n.ev("SIM_SWAP",{customer:cust("C-1")},"2026-12-10T23:00:30+06:00"));
  await n.post(n.transfer(1000,{},"2026-12-10T23:01:00+06:00")); // seq3
  // seq4 at exactly 10m after seq3, sim 10m30s ago -> floor 10, first_seen 2026-12-01 -> 9 days, pct floor(333*100/10000)=3
  const r=await n.post(n.transfer(333,{customer:cust("C-1"),counterparty:{account_id:"X-9",bank:"B",name:"N",first_seen:"2026-12-01"}},"2026-12-10T23:11:00+06:00"));
  ok(r.body.facts["f.out_count_10m"]===1&&r.body.facts["f.mins_since_sim_swap"]===10&&r.body.facts["counterparty.first_seen_days"]===9&&r.body.facts["txn.amount_pct_of_monthly_avg"]===3,"window inclusive + floors",JSON.stringify(r.body.facts));
  // seq5 one second later: seq3 now outside 10m, seq4 inside
  const r2=await n.post(n.transfer(100,{},"2026-12-10T23:11:01+06:00"));
  ok(r2.body.facts["f.out_count_10m"]===1,"window excludes >10m",JSON.stringify(r2.body.facts));
  n.server.close();
}
// duplicate rush same seq x20: one debit
{
  const n=await night({});
  const e=n.transfer(30000);
  const res=await Promise.all(Array.from({length:20},()=>n.post(e)));
  ok(res.every(r=>r.body.balance_after===70000),"duplicate rush one debit",JSON.stringify(res[0].body));
  n.server.close();
}
// default DECLINE no matched, self-internal, hold cap 0
{
  const n=await night({rules:{version:"T",default:{decision:"DECLINE",reason:"NONE"},rules:[]}});
  const r=await n.post(n.transfer(1000));
  ok(r.body.decision==="DECLINE"&&r.body.actions.length===0&&r.body.balance_after===100000,"default decline",JSON.stringify(r.body));
  n.server.close();
  const m=await night({});
  const self=await m.post(m.transfer(40000,{rail:"INTERNAL",counterparty:{account_id:"A-1",bank:"Byte",name:"Self",first_seen:"2026-01-01"}}));
  ok(self.body.balance_after===100000,"self internal net zero",JSON.stringify(self.body));
  m.server.close();
}
// facts missing on wrong event type; not over missing = true
{
  const rules={version:"T",default:{decision:"APPROVE",reason:"NONE"},rules:[{id:"R",priority:10,enabled:true,text:"If it is not the case that the merchant category is equal to \"GROCERY\", hold it as card testing, and keep checking the rest."}]};
  const n=await night({rules});
  const r=await n.post(n.transfer(1000));
  ok(r.body.decision==="HOLD","not over missing fact true",JSON.stringify(r.body));
  n.server.close();
}
// SESSION_END then late event / duplicate end
{
  const n=await night({});
  const end=n.ev("SESSION_END",{});
  const r=await n.post(end); const dup=await n.post(end);
  ok(r.body.decision==="ACK"&&JSON.stringify(r)===JSON.stringify(dup),"session end dup",JSON.stringify(r));
  n.server.close();
}
console.log(`\n${checks-failures}/${checks} passed`);
process.exit(failures?1:0);
