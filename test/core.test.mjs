import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/server.js";
import { compileRuleset } from "./stub-parser.mjs";

const cust = (id) => ({ id, segment:"GENERAL", age_band:"26-35", account_age_days:1000,
  last_active_days:1, avg_monthly_out:10000, home_geo:"Dhaka" });
const rule = (id, priority, when, then, stop=false, enabled=true) =>
  ({ id, priority, enabled, text: JSON.stringify({ when, then, stop }) });
const ruleset = (rules, def={decision:"APPROVE",reason:"NONE"}) =>
  ({ version:"T", default:def, rules });

async function start(t, { rules=[], cap=5, gap=80, accounts } = {}) {
  const server = createServer({ compileRuleset });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (ev) => {
    const res = await fetch(base + "/decide", { method:"POST",
      headers:{ "Content-Type":"application/json" }, body: JSON.stringify(ev) });
    return { status: res.status, body: await res.json() };
  };
  const raw = async (body) => {
    const res = await fetch(base + "/decide", { method:"POST",
      headers:{ "Content-Type":"application/json" }, body });
    return { status: res.status, body: await res.json() };
  };
  const sid = "S-" + Math.random().toString(36).slice(2);
  let seq = 0, minute = 0;
  const ev = (type, fields={}) => ({ session_id:sid, seq:++seq, type,
    ts:`2026-12-10T23:${String(minute++).padStart(2,"0")}:00+06:00`,
    received_at:"2026-12-10T23:59:00+06:00", ...fields });
  const startRes = await post(ev("SESSION_START", { config:{
    night_start:"2026-12-10T22:00:00+06:00", night_end:"2026-12-11T04:00:00+06:00",
    hold_capacity_per_hour:cap, gap_timeout_ms:gap,
    accounts: accounts || [{account_id:"A-1",customer_id:"C-1",balance:100000},
                           {account_id:"A-2",customer_id:"C-2",balance:5000}],
    rules: ruleset(rules),
  }}));
  assert.equal(startRes.status, 200, JSON.stringify(startRes));
  const transfer = (amount, extra={}) => ev("TRANSFER", { customer:cust("C-1"),
    account_id:"A-1", amount, rail:"NPSB", device_id:"D-1", geo:"Dhaka",
    counterparty:{account_id:"X-9",bank:"B",name:"N",first_seen:null}, ...extra });
  return { post, raw, ev, transfer, sid, base };
}

test("duplicates exact, mismatch 409, invalid does not take seq turn", async (t) => {
  const { post, transfer, ev } = await start(t);
  const e2 = transfer(1000);
  const r1 = await post(e2);
  assert.equal(r1.body.decision, "APPROVE");
  assert.equal(r1.body.balance_after, 99000);
  const dup = await post(e2);
  assert.deepEqual(dup, r1);
  const mismatch = await post({ ...e2, amount: 2000 });
  assert.deepEqual(mismatch, { status:409, body:{error:"PAYLOAD_MISMATCH"} });
  // invalid seq 3, then valid seq 3 works
  const bad = transfer(-5);
  assert.deepEqual(await post(bad), { status:400, body:{error:"INVALID_FIELD"} });
  const good = { ...transfer(500), seq: bad.seq };
  const r = await post(good);
  assert.equal(r.body.balance_after, 98500);
});

test("validation errors", async (t) => {
  const { post, raw, ev, transfer, sid } = await start(t);
  assert.deepEqual(await raw("{nope"), { status:400, body:{error:"MALFORMED_JSON"} });
  assert.deepEqual(await raw("[1]"), { status:400, body:{error:"MALFORMED_JSON"} });
  const missing = transfer(100); delete missing.amount;
  assert.deepEqual(await post(missing), { status:400, body:{error:"MISSING_FIELD"} });
  const unknownType = { ...ev("LOGIN",{customer:cust("C-1"),device_id:"D",geo:"Dhaka",success:true}), type:"WAT" };
  assert.deepEqual(await post(unknownType), { status:400, body:{error:"UNKNOWN_TYPE"} });
  const unknownSession = { ...transfer(100), session_id:"S-nope", seq:2 };
  assert.deepEqual(await post(unknownSession), { status:400, body:{error:"UNKNOWN_SESSION"} });
  const unknownAccount = transfer(100, { account_id:"A-zzz" });
  assert.deepEqual(await post(unknownAccount), { status:400, body:{error:"UNKNOWN_ACCOUNT"} });
  const unknownInternal = transfer(100, { rail:"INTERNAL",
    counterparty:{account_id:"A-zzz",bank:"B",name:"N",first_seen:null} });
  assert.deepEqual(await post(unknownInternal), { status:400, body:{error:"UNKNOWN_ACCOUNT"} });
  assert.ok(sid);
});

test("out-of-order buffering, gap timeout skip, stale 409", async (t) => {
  const { post, ev } = await start(t, { gap: 80 });
  const login = (seq) => ({ ...ev("LOGIN",{customer:cust("C-1"),device_id:"D",geo:"Dhaka",success:true}), seq });
  // send 3 before 2 concurrently: both ACK, processed in order
  const [r3, r2] = await Promise.all([post(login(3)), post(login(2))]);
  assert.equal(r2.body.decision, "ACK"); assert.equal(r3.body.decision, "ACK");
  // seq 5 with 4 missing: waits gap timeout then processes
  const r5 = await post(login(5));
  assert.equal(r5.body.decision, "ACK");
  // late 4 is stale
  assert.deepEqual(await post(login(4)), { status:409, body:{error:"STALE_SEQ"} });
});

test("hold capacity, verdict FRAUD release + confirmed fraud, freeze", async (t) => {
  const holdRule = rule("R-H", 10, {fact:"event.amount",op:"gte",value:10000},
    {decision:"HOLD",reason:"MULE_ACTIVITY"});
  const fraudRule = rule("R-F", 5, {fact:"counterparty.confirmed_fraud",op:"eq",value:true},
    {decision:"DECLINE",reason:"MULE_ACTIVITY",freeze:true}, true);
  const { post, transfer, ev } = await start(t, { rules:[holdRule, fraudRule], cap:1 });
  const h1 = await post(transfer(20000));
  assert.equal(h1.body.decision, "HOLD");
  assert.equal(h1.body.balance_after, 80000);
  assert.deepEqual(h1.body.facts, { "counterparty.confirmed_fraud": false });
  // capacity 1/hour used: second hold becomes approve
  const h2 = await post(transfer(20000));
  assert.equal(h2.body.decision, "APPROVE");
  assert.deepEqual(h2.body.reason_codes, ["HOLD_CAPACITY_EXCEEDED"]);
  assert.deepEqual(h2.body.matched_rules, ["R-H"]);
  assert.equal(h2.body.balance_after, 60000);
  // FRAUD verdict on held seq2 releases 20000 and confirms payee X-9
  const v = await post(ev("ANALYST_VERDICT", { ref_seq:2, verdict:"FRAUD" }));
  assert.equal(v.body.decision, "ACK");
  // next transfer to X-9: confirmed fraud -> decline + freeze (balance proves release: 80000)
  const d = await post(transfer(1000));
  assert.equal(d.body.decision, "DECLINE");
  assert.deepEqual(d.body.actions, [{type:"FREEZE",account_id:"A-1"}]);
  assert.equal(d.body.balance_after, 80000);
  // frozen now
  const f = await post(transfer(1000));
  assert.deepEqual(f.body.reason_codes, ["ACCOUNT_FROZEN"]);
  // money in still credited when frozen
  const s = await post(ev("SALARY_CREDIT",{customer:cust("C-1"),account_id:"A-1",amount:5000,source:"X"}));
  assert.equal(s.body.balance_after, 85000);
});

test("INTERNAL approve credits receiver; held + LEGIT captures and credits", async (t) => {
  const holdRule = rule("R-H", 10, {fact:"event.amount",op:"gte",value:10000},
    {decision:"HOLD",reason:"NONE"});
  const { post, transfer, ev } = await start(t, { rules:[holdRule] });
  const internal = (amount) => transfer(amount, { rail:"INTERNAL",
    counterparty:{account_id:"A-2",bank:"Byte",name:"Two",first_seen:"2026-01-01"} });
  const a = await post(internal(3000));
  assert.equal(a.body.balance_after, 97000);
  const h = await post(internal(20000));
  assert.equal(h.body.decision, "HOLD");
  assert.equal(h.body.balance_after, 77000);
  await post(ev("ANALYST_VERDICT", { ref_seq:3, verdict:"LEGIT" }));
  // C-2 spends: balance was 5000+3000+20000=28000; spend 1000 -> 27000
  const spend = await post(ev("BILL_PAY",{customer:cust("C-2"),account_id:"A-2",
    amount:1000,biller_category:"ELECTRICITY"}));
  assert.equal(spend.body.balance_after, 27000);
  // insufficient
  const ins = await post(transfer(999999));
  assert.deepEqual(ins.body.reason_codes, ["INSUFFICIENT_FUNDS"]);
});

test("features: current-counts, windows, facts only from enabled rules", async (t) => {
  const rules = [
    rule("R-1", 10, {all:[
      {fact:"f.out_sum_30m_inc",op:"gte",value:0},
      {fact:"f.senders_15m",op:"gte",value:0},
      {fact:"f.out_count_10m",op:"gte",value:0},
      {fact:"f.card_max_120m",op:"is_missing"},
      {fact:"txn.hour",op:"eq",value:23},
    ]}, {decision:"APPROVE",reason:"NONE"}),
    rule("R-OFF", 20, {fact:"f.failed_logins_60m",op:"gte",value:0},
      {decision:"DECLINE",reason:"NONE"}, false, false),
  ];
  const { post, transfer } = await start(t, { rules });
  const r1 = await post(transfer(4000));
  assert.deepEqual(r1.body.facts, {
    "f.out_sum_30m_inc":4000, "f.senders_15m":1, "f.out_count_10m":0,
    "f.card_max_120m":null, "txn.hour":23 });
  const r2 = await post(transfer(6000));
  assert.equal(r2.body.facts["f.out_sum_30m_inc"], 10000);
  assert.equal(r2.body.facts["f.out_count_10m"], 1);
  assert.equal(r2.body.facts["f.senders_15m"], 1);
});

test("session isolation", async (t) => {
  const a = await start(t);
  const b = await start(t);
  await a.post(a.transfer(90000));
  const r = await b.post(b.transfer(1000));
  assert.equal(r.body.balance_after, 99000);
});
