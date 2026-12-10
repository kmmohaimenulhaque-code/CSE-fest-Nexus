#!/usr/bin/env node
// Night Watch extreme simulator.
//
// SIMULATED RESULTS ONLY: every night here is synthetic, generated from a
// seed. Nothing in the output is a grader or hidden-night result.
//
// By default this spawns the service locally on an ephemeral port and does
// NOT touch the live deployment. Use --url https://... to target a deployed
// instance instead (bounded by the same flags; be polite).
//
//   node simulate.mjs --help
//   npm run simulate
//   npm run simulate:extreme
//   npm run build:simulation   # extreme preset + writes simulation/results.*

import { writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "./src/server.js";

// ---------- flags ----------
const DEFAULTS = {
  seed: 20261210, nights: 6, "events-per-night": 220, accounts: 12,
  concurrency: 24, "out-of-order-window": 12, "duplicate-rate": 0.08,
  "drop-rate": 0.02, "hold-capacity": 3, "rule-strictness": 0.7,
  "gap-timeout-ms": 300, url: "", write: false, out: "simulation",
};
function parseArgs(argv) {
  const o = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { printHelp(); process.exit(0); }
    if (a === "--write") { o.write = true; continue; }
    const m = a.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!m || !(m[1] in DEFAULTS)) { console.error(`unknown flag: ${a}\n`); printHelp(); process.exit(2); }
    const v = m[2] !== undefined ? m[2] : argv[++i];
    o[m[1]] = typeof DEFAULTS[m[1]] === "number" ? Number(v) : v;
  }
  // clamp to sane bounds so a typo cannot create an unbounded run
  o.nights = clampInt(o.nights, 1, 200); o["events-per-night"] = clampInt(o["events-per-night"], 10, 5000);
  o.accounts = clampInt(o.accounts, 2, 200); o.concurrency = clampInt(o.concurrency, 1, 100);
  o["out-of-order-window"] = clampInt(o["out-of-order-window"], 1, 200);
  o["duplicate-rate"] = clampNum(o["duplicate-rate"], 0, 0.9);
  o["drop-rate"] = clampNum(o["drop-rate"], 0, 0.5);
  o["hold-capacity"] = clampInt(o["hold-capacity"], 0, 1000);
  o["rule-strictness"] = clampNum(o["rule-strictness"], 0, 1);
  o["gap-timeout-ms"] = clampInt(o["gap-timeout-ms"], 50, 5000);
  return o;
}
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v) || lo)));
const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));
function printHelp() {
  console.log(`Night Watch simulator (simulated, synthetic nights only)

Usage: node simulate.mjs [flags]
  --seed N                 deterministic seed (default ${DEFAULTS.seed})
  --nights N               simulated nights / sessions (default ${DEFAULTS.nights})
  --events-per-night N     events per night incl. start/end (default ${DEFAULTS["events-per-night"]})
  --accounts N             accounts per night (default ${DEFAULTS.accounts})
  --concurrency N          max in-flight requests (default ${DEFAULTS.concurrency})
  --out-of-order-window N  shuffle deliveries within windows of N (default ${DEFAULTS["out-of-order-window"]})
  --duplicate-rate R       fraction of events redelivered exactly (default ${DEFAULTS["duplicate-rate"]})
  --drop-rate R            fraction withheld, then delivered late = STALE_SEQ (default ${DEFAULTS["drop-rate"]})
  --hold-capacity N        analyst holds per Dhaka hour (default ${DEFAULTS["hold-capacity"]})
  --rule-strictness R      0..1, higher = lower fraud thresholds (default ${DEFAULTS["rule-strictness"]})
  --gap-timeout-ms N       config.gap_timeout_ms sent in SESSION_START (default ${DEFAULTS["gap-timeout-ms"]})
  --url URL                target a deployed instance instead of spawning locally
  --write                  write <out>/results.json and <out>/results.svg
  --out DIR                results directory (default simulation)`);
}

// ---------- deterministic RNG ----------
function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---------- synthetic night generation ----------
const SEGMENTS = ["STUDENT","SALARIED","BUSINESS","ELDERLY","EXPAT_FAMILY","GENERAL"];
const AGES = ["18-25","26-35","36-45","46-59","60+"];
const GEOS = ["Dhaka","Rajshahi","Chattogram","Khulna","Sylhet"];
const tsAt = (mins) => { // night starts 22:00 Dhaka, whole seconds
  const base = Date.UTC(2026, 11, 10, 22, 0, 0) + mins * 60000;
  const d = new Date(base); const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth()+1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+06:00`;
};
function ruleset(strictness, version) {
  const holdAmt = Math.round(40000 - strictness * 32000);       // 8000..40000
  const declineAmt = Math.round(90000 - strictness * 50000);    // 40000..90000
  return { version, default: { decision: "APPROVE", reason: "NONE" }, rules: [
    { id: "R-ATO", priority: 10, enabled: true,
      text: `If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is ${declineAmt} Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.` },
    { id: "R-LOGIN", priority: 20, enabled: true,
      text: "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest." },
    { id: "R-BIG", priority: 30, enabled: true,
      text: `If the amount is at least ${holdAmt} Taka, hold it as mule activity, and keep checking the rest.` },
    { id: "R-CARD", priority: 40, enabled: true,
      text: "If the number of card payments on the same card in the 5 minutes before this one is 3 or more, hold it as card testing, and keep checking the rest." },
    { id: "R-UNKNOWN", priority: 50, enabled: true,
      text: "If the customer's risk score is 700 or more, decline it as mule activity, and keep checking the rest." },
    { id: "R-OFF", priority: 60, enabled: false,
      text: "If the amount is at least 1 Taka, decline it as card testing, and don't check any further rules." },
  ]};
}
function genNight(rand, opts, nightIdx) {
  const sid = `SIM-${opts.seed}-${nightIdx}`;
  const accounts = [], customers = [];
  for (let i = 0; i < opts.accounts; i++) {
    const cid = `C-${100 + i}`, aid = `A-${100 + i}`;
    accounts.push({ account_id: aid, customer_id: cid, balance: 20000 + Math.floor(rand() * 180000) });
    customers.push({ id: cid, segment: SEGMENTS[Math.floor(rand()*SEGMENTS.length)],
      age_band: AGES[Math.floor(rand()*AGES.length)], account_age_days: 30 + Math.floor(rand()*3000),
      last_active_days: Math.floor(rand()*400), avg_monthly_out: Math.floor(rand()*60000),
      home_geo: GEOS[Math.floor(rand()*GEOS.length)] });
  }
  const events = []; let seq = 0; let minute = 0;
  const moneySeqs = [];
  const push = (type, fields) => {
    minute += 1 + Math.floor(rand() * 4);
    const ev = { session_id: sid, seq: ++seq, type, ts: tsAt(minute), received_at: tsAt(minute), ...fields };
    events.push(ev); return ev;
  };
  push("SESSION_START", { config: { night_start: tsAt(0), night_end: tsAt(360),
    hold_capacity_per_hour: opts["hold-capacity"], gap_timeout_ms: opts["gap-timeout-ms"],
    accounts, rules: ruleset(opts["rule-strictness"], "SIM-R1") } });
  const pick = () => Math.floor(rand() * opts.accounts);
  const amount = () => [100, 500, 2000, 9000, 15000, 45000, 80000][Math.floor(rand()*7)] + Math.floor(rand()*900);
  const total = opts["events-per-night"];
  while (seq < total - 1) {
    const i = pick(), cust = customers[i], aid = accounts[i].account_id;
    const roll = rand();
    // mid-night rules update, once, reading all prior history
    if (seq === Math.floor(total / 2)) {
      push("RULES_UPDATE", { rules: ruleset(Math.min(1, opts["rule-strictness"] + 0.15), "SIM-R2") }); continue;
    }
    if (roll < 0.34) { // TRANSFER, sometimes INTERNAL, sometimes new payee
      const internal = rand() < 0.25; const j = pick();
      const ev = push("TRANSFER", { customer: cust, account_id: aid, amount: amount(),
        rail: internal ? "INTERNAL" : ["NPSB","BEFTN","RTGS"][Math.floor(rand()*3)],
        device_id: `D-${i}`, geo: rand() < 0.7 ? cust.home_geo : GEOS[Math.floor(rand()*GEOS.length)],
        counterparty: internal
          ? { account_id: accounts[j].account_id, bank: "Byte City Bank", name: "Internal", first_seen: rand() < 0.5 ? null : "2026-01-15" }
          : { account_id: `X-${700 + Math.floor(rand()*40)}`, bank: "Other Bank", name: "Payee", first_seen: rand() < 0.45 ? null : "2026-02-01" },
        memo: rand() < 0.3 ? "urgent invest" : null });
      moneySeqs.push(ev.seq);
    } else if (roll < 0.44) {
      moneySeqs.push(push("MFS_CASHOUT", { customer: cust, account_id: aid, amount: amount(),
        agent_id: `AG-${Math.floor(rand()*20)}`, geo: cust.home_geo, memo: null }).seq);
    } else if (roll < 0.54) {
      moneySeqs.push(push("CARD_TXN", { customer: cust, account_id: aid, amount: amount(),
        card_id: `CARD-${i}`, merchant: { id: `M-${Math.floor(rand()*30)}`, category: "GROCERY", country: "BD" },
        entry_mode: rand() < 0.5 ? "ONLINE" : "POS" }).seq);
    } else if (roll < 0.62) {
      moneySeqs.push(push("BILL_PAY", { customer: cust, account_id: aid, amount: amount(), biller_category: "ELECTRICITY" }).seq);
    } else if (roll < 0.70) {
      push(rand() < 0.5 ? "SALARY_CREDIT" : "REMITTANCE_IN", rand() < 0.5
        ? { customer: cust, account_id: aid, amount: amount(), source: "Employer" }
        : { customer: cust, account_id: aid, amount: amount(), source_country: "SA" });
      // fix: the branch above may mismatch fields; normalise below
      const ev = events[events.length - 1];
      if (ev.type === "SALARY_CREDIT") { delete ev.source_country; ev.source = "Employer"; }
      else { delete ev.source; ev.source_country = "SA"; }
    } else if (roll < 0.80) {
      push("LOGIN", { customer: cust, device_id: `D-${i}`, geo: cust.home_geo, success: rand() < 0.55 });
    } else if (roll < 0.85) push("SIM_SWAP", { customer: cust });
    else if (roll < 0.89) push("BENEFICIARY_ADD", { customer: cust,
      beneficiary: { account_id: `X-${700 + Math.floor(rand()*40)}`, bank: "Other Bank", name: "Payee" } });
    else if (roll < 0.92) push("DEVICE_CHANGE", { customer: cust, old_device_id: `D-${i}`, new_device_id: `D-${i}b` });
    else if (roll < 0.95) push("PASSWORD_RESET", { customer: cust, device_id: `D-${i}`, method: "SMS_OTP" });
    else if (moneySeqs.length) {
      push("ANALYST_VERDICT", { ref_seq: moneySeqs[Math.floor(rand()*moneySeqs.length)],
        verdict: rand() < 0.5 ? "FRAUD" : "LEGIT" });
    } else push("LOGIN", { customer: cust, device_id: `D-${i}`, geo: cust.home_geo, success: true });
  }
  push("SESSION_END", {});
  return { sid, accounts, events };
}

// ---------- HTTP client with latency ----------
async function post(base, ev, latencies) {
  const t0 = performance.now();
  const r = await fetch(base + "/decide", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(ev) });
  const body = await r.json().catch(() => ({}));
  const ms = performance.now() - t0; latencies.push(ms);
  return { status: r.status, body, ms };
}
async function pool(items, limit, fn) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// ---------- invariant tracking ----------
const MONEY_OUT = new Set(["TRANSFER","MFS_CASHOUT","CARD_TXN","BILL_PAY"]);
const MONEY_IN = new Set(["SALARY_CREDIT","REMITTANCE_IN"]);
function checkLedger(night, bySeq, dropped) {
  // Recompute available balances from responses in seq order and compare
  // every balance_after. Dropped (never processed) events are skipped.
  const bal = new Map(night.accounts.map(a => [a.account_id, a.balance]));
  const holds = new Map(); let ok = true, detail = "";
  for (const ev of night.events) {
    if (dropped.has(ev.seq)) continue;
    const r = bySeq.get(ev.seq); if (!r || r.status !== 200) continue;
    const d = r.body.decision;
    if (MONEY_IN.has(ev.type) && d === "APPROVE") bal.set(ev.account_id, bal.get(ev.account_id) + ev.amount);
    if (MONEY_OUT.has(ev.type)) {
      if (d === "APPROVE" || d === "HOLD") {
        bal.set(ev.account_id, bal.get(ev.account_id) - ev.amount);
        if (ev.type === "TRANSFER" && ev.rail === "INTERNAL" && d === "APPROVE")
          bal.set(ev.counterparty.account_id, bal.get(ev.counterparty.account_id) + ev.amount);
        if (d === "HOLD") holds.set(ev.seq, ev);
      }
      if (r.body.balance_after !== bal.get(ev.account_id)) {
        ok = false; detail = `seq ${ev.seq} balance_after ${r.body.balance_after} != ledger ${bal.get(ev.account_id)}`;
      }
      if (bal.get(ev.account_id) < 0) { ok = false; detail = `seq ${ev.seq} negative balance`; }
    }
    if (MONEY_IN.has(ev.type) && r.body.balance_after !== bal.get(ev.account_id)) {
      ok = false; detail = `seq ${ev.seq} credit balance_after ${r.body.balance_after} != ledger ${bal.get(ev.account_id)}`;
    }
    if (ev.type === "ANALYST_VERDICT" && holds.has(ev.ref_seq)) {
      const h = holds.get(ev.ref_seq); holds.delete(ev.ref_seq);
      if (ev.verdict === "FRAUD") bal.set(h.account_id, bal.get(h.account_id) + h.amount);
      else if (h.type === "TRANSFER" && h.rail === "INTERNAL")
        bal.set(h.counterparty.account_id, bal.get(h.counterparty.account_id) + h.amount);
    }
  }
  return { ok, detail };
}

// ---------- deterministic edge-case suite ----------
async function edgeSuite(base, latencies, stamp) {
  const checks = [];
  const ok = (cond, label) => checks.push({ label, pass: !!cond });
  const cust = { id: "C-E1", segment: "ELDERLY", age_band: "60+", account_age_days: 2000,
    last_active_days: 900, avg_monthly_out: 5000, home_geo: "Rajshahi" };
  let seq = 0; const sid = `SIM-EDGE-${stamp}`;
  const ev = (type, fields = {}, min = seq * 2) => ({ session_id: sid, seq: ++seq, type,
    ts: tsAt(min), received_at: tsAt(min), ...fields });
  const rules = { version: "EDGE", default: { decision: "APPROVE", reason: "NONE" }, rules: [
    { id: "R-FREEZE", priority: 10, enabled: true,
      text: "If the amount is at least 50000 Taka, decline it as an account takeover and freeze the account, and don't check any further rules." },
    { id: "R-HOLD", priority: 20, enabled: true,
      text: "If the amount is at least 10000 Taka, hold it as mule activity, and keep checking the rest." } ] };
  const start = await post(base, ev("SESSION_START", { config: { night_start: tsAt(0), night_end: tsAt(360),
    hold_capacity_per_hour: 1, gap_timeout_ms: 250,
    accounts: [{ account_id: "A-E1", customer_id: "C-E1", balance: 100000 },
               { account_id: "A-E2", customer_id: "C-E2", balance: 5000 }], rules } }), latencies);
  ok(start.status === 200 && start.body.decision === "ACK", "edge: session start ACK");
  const tr = (amount, over = {}) => ev("TRANSFER", { customer: cust, account_id: "A-E1", amount,
    rail: "NPSB", device_id: "D-E1", geo: "Dhaka",
    counterparty: { account_id: "X-E9", bank: "B", name: "N", first_seen: null }, ...over });
  // hold + capacity exhaustion (cap 1/hour, same Dhaka hour)
  const h1 = await post(base, tr(20000), latencies);
  ok(h1.body.decision === "HOLD" && h1.body.balance_after === 80000, "edge: hold reserves funds");
  const h2 = await post(base, tr(20000), latencies);
  ok(h2.body.decision === "APPROVE" && h2.body.reason_codes[0] === "HOLD_CAPACITY_EXCEEDED",
    "edge: hold capacity exhausted -> approve");
  // duplicate identical + payload mismatch
  const dupEv = tr(1000); const d1 = await post(base, dupEv, latencies);
  const d2 = await post(base, { ...dupEv }, latencies);
  ok(JSON.stringify(d1.body) === JSON.stringify(d2.body) && d1.status === d2.status,
    "edge: duplicate answer identical");
  const mm = await post(base, { ...dupEv, amount: 2000 }, latencies);
  ok(mm.status === 409 && mm.body.error === "PAYLOAD_MISMATCH", "edge: payload mismatch 409");
  // verdict FRAUD releases the hold (seq 2)
  await post(base, ev("ANALYST_VERDICT", { ref_seq: 2, verdict: "FRAUD" }), latencies);
  // INTERNAL approved credits receiver; probe receiver balance
  const cust2 = { ...cust, id: "C-E2" };
  await post(base, tr(3000, { rail: "INTERNAL",
    counterparty: { account_id: "A-E2", bank: "Byte City Bank", name: "Two", first_seen: "2026-01-01" } }), latencies);
  const probe = await post(base, ev("BILL_PAY", { customer: cust2, account_id: "A-E2", amount: 8000,
    biller_category: "ELECTRICITY" }), latencies);
  ok(probe.body.balance_after === 0, "edge: INTERNAL approve credited receiver (5000+3000-8000=0)");
  // freeze, then credit-in still works, money-out declined frozen
  const fz = await post(base, tr(60000), latencies);
  ok(fz.body.decision === "DECLINE" && fz.body.actions?.[0]?.type === "FREEZE", "edge: freeze action");
  const cred = await post(base, ev("REMITTANCE_IN", { customer: cust, account_id: "A-E1",
    amount: 7000, source_country: "SA" }), latencies);
  ok(cred.body.decision === "APPROVE", "edge: credit-in to frozen account approved");
  const out = await post(base, tr(100), latencies);
  ok(out.body.decision === "DECLINE" && out.body.reason_codes[0] === "ACCOUNT_FROZEN",
    "edge: money-out from frozen declined");
  // validation errors do not take the seq turn
  const badSeq = seq + 1;
  const bad = await post(base, { session_id: sid, seq: badSeq, type: "TRANSFER",
    ts: tsAt(200), received_at: tsAt(200), customer: cust, account_id: "A-E1", amount: -5,
    rail: "NPSB", device_id: "D-E1", geo: "Dhaka",
    counterparty: { account_id: "X-E9", bank: "B", name: "N", first_seen: null } }, latencies);
  ok(bad.status === 400 && bad.body.error === "INVALID_FIELD", "edge: validation INVALID_FIELD");
  seq = badSeq - 1;
  const retry = await post(base, ev("SESSION_END", {}, 210), latencies);
  ok(retry.status === 200, "edge: valid retry same seq after invalid");
  // dropped seq + gap timeout + late stale (fresh session)
  let s2 = 0; const sid2 = `SIM-EDGE2-${stamp}`;
  const ev2 = (type, fields = {}) => ({ session_id: sid2, seq: ++s2, type,
    ts: tsAt(s2 * 2), received_at: tsAt(s2 * 2), ...fields });
  await post(base, ev2("SESSION_START", { config: { night_start: tsAt(0), night_end: tsAt(360),
    hold_capacity_per_hour: 5, gap_timeout_ms: 250,
    accounts: [{ account_id: "A-E1", customer_id: "C-E1", balance: 100000 }], rules } }), latencies);
  const e3 = { ...ev2("LOGIN", { customer: cust, device_id: "D-E1", geo: "Dhaka", success: true }), seq: 3 };
  s2 = 3;
  const r3 = await post(base, e3, latencies); // seq 2 dropped; gap timeout skips it
  ok(r3.status === 200, "edge: gap timeout skips dropped seq");
  const late = await post(base, { ...e3, seq: 2 }, latencies);
  ok(late.status === 409 && late.body.error === "STALE_SEQ", "edge: late dropped event STALE_SEQ");
  // unknown session / unknown type
  const us = await post(base, { session_id: `SIM-NONE-${stamp}`, seq: 5, type: "LOGIN",
    ts: tsAt(10), received_at: tsAt(10), customer: cust, device_id: "D", geo: "Dhaka", success: true }, latencies);
  ok(us.status === 400 && us.body.error === "UNKNOWN_SESSION", "edge: unknown session");
  return checks;
}

// ---------- main ----------
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rand = rng(opts.seed);
  let server = null, base = opts.url.replace(/\/$/, "");
  if (!base) {
    server = createServer();
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  }
  const stamp = `${opts.seed}-${Date.now().toString(36)}`;
  const latencies = [], decisions = { APPROVE: 0, HOLD: 0, DECLINE: 0, ACK: 0 };
  const errors = {}; let takaHeld = 0, takaDeclined = 0, requests = 0;
  const invariants = [];
  const inv = (label, pass, detail = "") => invariants.push({ label, pass: !!pass, detail });
  const t0 = performance.now();
  try {
    const health = await fetch(base + "/health").then(r => r.json()).catch(() => ({}));
    inv("health returns {status:ok}", health.status === "ok", JSON.stringify(health));
    let dupOk = true, staleOk = true, ledgerOk = true, ledgerDetail = "", negOk = true;
    for (let n = 0; n < opts.nights; n++) {
      const night = genNight(rand, opts, n);
      const bySeq = new Map();
      const [start, ...rest] = night.events;
      const sr = await post(base, start, latencies); requests++;
      bySeq.set(start.seq, sr); if (sr.body.decision) decisions[sr.body.decision]++;
      // choose drops (never start/end) and duplicates deterministically
      const dropped = new Set(), dupSeqs = new Set();
      for (const ev of rest) {
        if (ev.type !== "SESSION_END" && rand() < opts["drop-rate"]) dropped.add(ev.seq);
        else if (rand() < opts["duplicate-rate"]) dupSeqs.add(ev.seq);
      }
      const deliver = rest.filter(ev => !dropped.has(ev.seq));
      // shuffle within out-of-order windows
      const w = opts["out-of-order-window"]; const shuffled = [];
      for (let i = 0; i < deliver.length; i += w) {
        const chunk = deliver.slice(i, i + w);
        for (let j = chunk.length - 1; j > 0; j--) {
          const k = Math.floor(rand() * (j + 1)); [chunk[j], chunk[k]] = [chunk[k], chunk[j]];
        }
        shuffled.push(...chunk);
      }
      const results = await pool(shuffled, opts.concurrency, ev => post(base, ev, latencies));
      requests += shuffled.length;
      shuffled.forEach((ev, i) => {
        bySeq.set(ev.seq, results[i]);
        const b = results[i].body;
        if (b.decision) decisions[b.decision] = (decisions[b.decision] || 0) + 1;
        if (results[i].status >= 400) errors[b.error || results[i].status] =
          (errors[b.error || results[i].status] || 0) + 1;
        if (typeof b.balance_after === "number" && b.balance_after < 0) negOk = false;
        if (MONEY_OUT.has(ev.type) && b.decision === "HOLD") takaHeld += ev.amount;
        if (MONEY_OUT.has(ev.type) && b.decision === "DECLINE") takaDeclined += ev.amount;
      });
      // exact duplicates must repeat the first answer byte-for-byte
      for (const ev of rest.filter(e => dupSeqs.has(e.seq))) {
        const again = await post(base, ev, latencies); requests++;
        const first = bySeq.get(ev.seq);
        if (!first || again.status !== first.status ||
            JSON.stringify(again.body) !== JSON.stringify(first.body)) dupOk = false;
      }
      // dropped events delivered late must be STALE_SEQ
      for (const ev of rest.filter(e => dropped.has(e.seq))) {
        const late = await post(base, ev, latencies); requests++;
        if (!(late.status === 409 && late.body.error === "STALE_SEQ")) staleOk = false;
        errors.STALE_SEQ = (errors.STALE_SEQ || 0) + (late.body.error === "STALE_SEQ" ? 1 : 0);
      }
      const led = checkLedger(night, bySeq, dropped);
      if (!led.ok) { ledgerOk = false; ledgerDetail = `night ${n}: ${led.detail}`; }
    }
    inv("balance never negative", negOk);
    inv("duplicate answers identical", dupOk);
    inv("dropped seq late delivery = STALE_SEQ", staleOk);
    inv("seq-order ledger matches every balance_after", ledgerOk, ledgerDetail);
    inv("session isolation (same account ids, independent nights)", ledgerOk,
      "ledger recomputed per night; cross-session leakage would break it");
    const edge = await edgeSuite(base, latencies, stamp);
    for (const c of edge) inv(c.label, c.pass);
    requests += latencies.length - requests; // edge-suite requests included in latencies
  } finally {
    if (server) server.close();
  }
  const wallMs = performance.now() - t0;
  const sorted = [...latencies].sort((a, b) => a - b);
  const pct = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0;
  const latency = { p50_ms: +pct(0.5).toFixed(2), p95_ms: +pct(0.95).toFixed(2),
    max_ms: +(sorted[sorted.length - 1] || 0).toFixed(2) };
  inv("every response within 8s grader timeout", latency.max_ms < 8000, `max ${latency.max_ms}ms`);
  const passed = invariants.filter(i => i.pass).length;
  const results = {
    simulated: true,
    disclaimer: "SIMULATED results from synthetic seeded nights. Not grader results, not hidden-night results.",
    generated_at: new Date().toISOString(),
    target: opts.url ? opts.url : "local ephemeral instance (spawned by simulate.mjs)",
    parameters: { seed: opts.seed, nights: opts.nights, events_per_night: opts["events-per-night"],
      accounts: opts.accounts, concurrency: opts.concurrency,
      out_of_order_window: opts["out-of-order-window"], duplicate_rate: opts["duplicate-rate"],
      drop_rate: opts["drop-rate"], hold_capacity: opts["hold-capacity"],
      rule_strictness: opts["rule-strictness"], gap_timeout_ms: opts["gap-timeout-ms"] },
    totals: { requests: latencies.length, wall_ms: Math.round(wallMs),
      throughput_req_per_s: +(latencies.length / (wallMs / 1000)).toFixed(1),
      decisions, errors, taka_held: takaHeld, taka_declined: takaDeclined },
    latency,
    invariants, invariant_summary: `${passed}/${invariants.length} passed`,
  };
  console.log("SIMULATED RESULTS (synthetic nights, not grader results)");
  console.log(JSON.stringify(results, null, 2));
  if (opts.write) {
    mkdirSync(opts.out, { recursive: true });
    writeFileSync(`${opts.out}/results.json`, JSON.stringify(results, null, 2) + "\n");
    writeFileSync(`${opts.out}/results.svg`, renderSvg(results));
    console.log(`wrote ${opts.out}/results.json and ${opts.out}/results.svg`);
  }
  if (passed !== invariants.length) process.exit(1);
}

// ---------- SVG graph ----------
export function renderSvg(r) {
  const W = 920, H = 520, esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const dec = r.totals.decisions, decMax = Math.max(1, ...Object.values(dec));
  const lat = [["p50", r.latency.p50_ms], ["p95", r.latency.p95_ms], ["max", r.latency.max_ms]];
  const latMax = Math.max(1, ...lat.map(x => x[1]));
  const bar = (x, y, w, h, fill) => `<rect x="${x}" y="${y}" width="${Math.max(2, w)}" height="${h}" rx="4" fill="${fill}"/>`;
  const text = (x, y, s, size = 14, fill = "#e8eef7", anchor = "start", weight = "400") =>
    `<text x="${x}" y="${y}" font-family="system-ui,sans-serif" font-size="${size}" fill="${fill}" text-anchor="${anchor}" font-weight="${weight}">${esc(s)}</text>`;
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`;
  s += `<rect width="${W}" height="${H}" fill="#0b1220"/>`;
  s += text(36, 48, "Night Watch — Simulated results — not grader results", 24, "#ffffff", "start", "700");
  s += text(36, 76, `${r.totals.requests} requests · ${r.parameters.nights} synthetic nights × ${r.parameters.events_per_night} events · seed ${r.parameters.seed} · ${r.totals.throughput_req_per_s} req/s · invariants ${r.invariant_summary}`, 14, "#9fb3c8");
  // decision mix
  s += text(36, 124, "Decision mix (simulated)", 17, "#ffffff", "start", "600");
  const colors = { APPROVE: "#2ecc71", HOLD: "#f5b041", DECLINE: "#e74c3c", ACK: "#5dade2" };
  Object.entries(dec).forEach(([k, v], i) => {
    const y = 144 + i * 44;
    s += text(36, y + 20, k, 14, "#cfe0f1");
    s += bar(150, y, 300 * v / decMax, 26, colors[k] || "#888");
    s += text(462, y + 20, v, 14, "#ffffff");
  });
  // latency
  s += text(540, 124, "Latency ms (simulated, 8s limit)", 17, "#ffffff", "start", "600");
  lat.forEach(([k, v], i) => {
    const y = 144 + i * 44;
    s += text(540, y + 20, k, 14, "#cfe0f1");
    s += bar(600, y, 220 * v / latMax, 26, "#8e6cc8");
    s += text(832, y + 20, v, 14, "#ffffff");
  });
  s += text(540, 292, `Taka held ${r.totals.taka_held.toLocaleString("en-US")} · declined ${r.totals.taka_declined.toLocaleString("en-US")}`, 14, "#cfe0f1");
  s += text(540, 318, `Errors: ${Object.entries(r.totals.errors).map(([k, v]) => `${k} ${v}`).join(" · ") || "none"}`, 14, "#cfe0f1");
  // invariants
  s += text(36, 356, "Invariant checks (simulated)", 17, "#ffffff", "start", "600");
  r.invariants.slice(0, 8).forEach((inv, i) => {
    const x = i % 2 === 0 ? 36 : 480, y = 384 + Math.floor(i / 2) * 30;
    s += text(x, y, `${inv.pass ? "✓" : "✗"} ${inv.label.length > 52 ? inv.label.slice(0, 52) + "…" : inv.label}`,
      13, inv.pass ? "#2ecc71" : "#e74c3c");
  });
  s += text(36, H - 24, `Generated ${r.generated_at} · reproduce: npm run build:simulation · synthetic data only`, 12, "#7d92ab");
  return s + "</svg>\n";
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop()))
  main().catch(e => { console.error(e); process.exit(1); });
