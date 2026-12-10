import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, createService } from "../src/server.js";
import { compileRuleset as stubCompile } from "./stub-parser.mjs";
import { compileRuleset } from "../src/parser.js";

const cust = { id:"C-1", segment:"GENERAL", age_band:"26-35", account_age_days:1000,
  last_active_days:1, avg_monthly_out:10000, home_geo:"Dhaka" };
const startEv = (sid, gap=50) => ({ session_id:sid, seq:1, type:"SESSION_START",
  ts:"2026-12-10T22:00:00+06:00", received_at:"2026-12-10T22:00:00+06:00",
  config:{ night_start:"2026-12-10T22:00:00+06:00", night_end:"2026-12-11T04:00:00+06:00",
    hold_capacity_per_hour:5, gap_timeout_ms:gap,
    accounts:[{account_id:"A-1",customer_id:"C-1",balance:100000}],
    rules:{ version:"T", default:{decision:"APPROVE",reason:"NONE"}, rules:[] } } });
const login = (sid, seq) => ({ session_id:sid, seq, type:"LOGIN",
  ts:"2026-12-10T23:00:00+06:00", received_at:"2026-12-10T23:00:00+06:00",
  customer:cust, device_id:"D-1", geo:"Dhaka", success:true });

test("huge seq gap does not loop; stale/duplicate/mismatch preserved", async () => {
  const svc = createService({ compileRuleset: stubCompile });
  assert.equal((await svc.decide(startEv("S-gap"))).status, 200);
  const huge = login("S-gap", 1_000_000_000);
  const t0 = Date.now();
  const r = await svc.decide(huge); // waits one gap timeout, then O(1) skip
  assert.ok(Date.now() - t0 < 2000, "huge gap must not iterate seq-by-seq");
  assert.equal(r.body.decision, "ACK");
  // late event from inside the skipped range is stale
  assert.deepEqual(await svc.decide(login("S-gap", 2)),
    { status:409, body:{ error:"STALE_SEQ" } });
  // duplicate of the huge seq returns the exact first response
  assert.deepEqual(await svc.decide(huge), r);
  // same seq, different payload is a mismatch
  assert.deepEqual(await svc.decide({ ...huge, success:false }),
    { status:409, body:{ error:"PAYLOAD_MISMATCH" } });
});

test("body size cap returns MALFORMED_JSON and service stays up", async (t) => {
  const server = createServer({ compileRuleset: stubCompile });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const big = JSON.stringify({ pad: "x".repeat(1_100_000) });
  const res = await fetch(base + "/decide", { method:"POST",
    headers:{ "Content-Type":"application/json" }, body: big });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error:"MALFORMED_JSON" });
  const health = await fetch(base + "/health");
  assert.deepEqual(await health.json(), { status:"ok" });
});

test("session cap evicts oldest ended first; SESSION_END duplicate within cap", async () => {
  const svc = createService({ compileRuleset: stubCompile, maxSessions: 3 });
  for (const sid of ["S-a","S-b","S-c"])
    assert.equal((await svc.decide(startEv(sid))).status, 200);
  const end = { session_id:"S-a", seq:2, type:"SESSION_END",
    ts:"2026-12-10T23:30:00+06:00", received_at:"2026-12-10T23:30:00+06:00" };
  const endRes = await svc.decide(end);
  assert.equal(endRes.body.decision, "ACK");
  assert.deepEqual(await svc.decide(end), endRes); // duplicate still answered
  // 4th session evicts ended S-a, not active S-b/S-c
  assert.equal((await svc.decide(startEv("S-d"))).status, 200);
  assert.equal(svc.sessions.has("S-a"), false);
  assert.equal(svc.sessions.has("S-b"), true);
  assert.equal(svc.sessions.size, 3);
});

test("buffer cap rejects far-future flood but never the next seq", async () => {
  const svc = createService({ compileRuleset: stubCompile, maxBuffered: 2 });
  await svc.decide(startEv("S-buf", 5000));
  const p3 = svc.decide(login("S-buf", 3));
  const p4 = svc.decide(login("S-buf", 4));
  assert.deepEqual(await svc.decide(login("S-buf", 5)),
    { status:400, body:{ error:"INVALID_FIELD" } });
  assert.equal((await svc.decide(login("S-buf", 2))).body.decision, "ACK");
  assert.equal((await p3).body.decision, "ACK");
  assert.equal((await p4).body.decision, "ACK");
});

test("parser complexity guards fail fast, normal rules unaffected", () => {
  const rs = (text) => ({ version:"T", default:{decision:"APPROVE",reason:"NONE"},
    rules:[{ id:"R1", priority:1, enabled:true, text }] });
  assert.throws(() => compileRuleset(rs("x".repeat(5000))), /too long/);
  const pathological = "If " + Array(400).fill("the amount is at least 1 Taka").join(" and ")
    + ", decline it as mule activity, and don't check any further rules.";
  const t0 = Date.now();
  try { compileRuleset(rs(pathological)); } catch { /* 422 path is acceptable */ }
  assert.ok(Date.now() - t0 < 3000, "pathological rule must not hang");
  const ok = compileRuleset(rs(
    "If the amount is 50000 Taka or more, hold it for the analysts as mule activity, and keep checking the rest."));
  assert.equal(ok.rules[0].then.decision, "HOLD");
});

test("per-session event cap bounds retained state; duplicates still answered", async () => {
  const svc = createService({ compileRuleset: stubCompile, maxEventsPerSession: 3 });
  assert.equal((await svc.decide(startEv("S-cap"))).status, 200);
  const l2 = login("S-cap", 2), l3 = login("S-cap", 3);
  assert.equal((await svc.decide(l2)).body.decision, "ACK");
  assert.equal((await svc.decide(l3)).body.decision, "ACK");
  assert.deepEqual(await svc.decide(login("S-cap", 4)),
    { status:400, body:{ error:"INVALID_FIELD" } });
  assert.deepEqual(await svc.decide(l3), await svc.decide(l3)); // duplicate ok
  assert.equal(svc.sessions.get("S-cap").history.length, 3);
});
