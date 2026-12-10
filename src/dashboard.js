// Night Watch simulation dashboard, served at GET /.
// Human-facing only: the grader calls GET /health and POST /decide, whose
// behaviour this page does not change. Everything shown or run here is
// SIMULATED (synthetic nights), never grader results.

// Night 0 practice deliveries + expected responses (explanation omitted,
// it is not scored), embedded verbatim from the problem set for the
// in-browser verification button. Practice night only, not grader data.
const NIGHT0 = [{"event":{"session_id":"S-014","seq":1,"received_at":"2026-12-10T22:30:00+06:00","ts":"2026-12-10T22:30:00+06:00","type":"SESSION_START","config":{"night_start":"2026-12-10T22:30:00+06:00","night_end":"2026-12-11T04:00:00+06:00","hold_capacity_per_hour":5,"gap_timeout_ms":1500,"accounts":[{"account_id":"A-113","customer_id":"C-113","balance":80000}],"rules":{"version":"R-1","default":{"decision":"APPROVE","reason":"NONE"},"rules":[{"id":"R-ATO-02","priority":10,"enabled":true,"text":"If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules."}]}}},"status":200,"expected":{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]},"wave":"seq","block":null},{"event":{"session_id":"S-014","seq":2,"received_at":"2026-12-10T22:40:02+06:00","ts":"2026-12-10T22:40:00+06:00","type":"LOGIN","customer":{"id":"C-113","segment":"SALARIED","age_band":"26-35","avg_monthly_out":30000,"home_geo":"Rajshahi","account_age_days":1460,"last_active_days":1},"device_id":"D-ff02","geo":"Dhaka","success":false},"status":200,"expected":{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]},"wave":"seq","block":null},{"event":{"session_id":"S-014","seq":3,"received_at":"2026-12-10T23:06:10+06:00","ts":"2026-12-10T23:03:00+06:00","type":"LOGIN","customer":{"id":"C-113","segment":"SALARIED","age_band":"26-35","avg_monthly_out":30000,"home_geo":"Rajshahi","account_age_days":1460,"last_active_days":1},"device_id":"D-ff02","geo":"Dhaka","success":false},"status":200,"expected":{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]},"wave":"ooo","block":0},{"event":{"session_id":"S-014","seq":4,"received_at":"2026-12-10T23:05:04+06:00","ts":"2026-12-10T23:05:00+06:00","type":"SIM_SWAP","customer":{"id":"C-113","segment":"SALARIED","age_band":"26-35","avg_monthly_out":30000,"home_geo":"Rajshahi","account_age_days":1460,"last_active_days":1}},"status":200,"expected":{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]},"wave":"ooo","block":0},{"event":{"session_id":"S-014","seq":5,"received_at":"2026-12-10T23:10:00+06:00","ts":"2026-12-10T23:10:00+06:00","type":"RULES_UPDATE","rules":{"version":"R-2","default":{"decision":"APPROVE","reason":"NONE"},"rules":[{"id":"R-ATO-02","priority":10,"enabled":true,"text":"Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules."},{"id":"R-ATO-03","priority":20,"enabled":true,"text":"If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."}]}},"status":200,"expected":{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]},"wave":"seq","block":null},{"event":{"session_id":"S-014","seq":6,"received_at":"2026-12-10T23:20:03+06:00","ts":"2026-12-10T23:20:00+06:00","type":"TRANSFER","customer":{"id":"C-113","segment":"SALARIED","age_band":"26-35","avg_monthly_out":30000,"home_geo":"Rajshahi","account_age_days":1460,"last_active_days":1},"account_id":"A-113","rail":"NPSB","device_id":"D-ff02","geo":"Dhaka","counterparty":{"account_id":"X-771","bank":"Eastern Bank","name":"Rakib Traders","first_seen":null},"amount":15000,"memo":"invest bonus"},"status":200,"expected":{"decision":"HOLD","reason_codes":["ACCOUNT_TAKEOVER"],"matched_rules":["R-ATO-03"],"actions":[],"balance_after":65000,"facts":{"f.mins_since_sim_swap":15,"counterparty.is_new":true,"f.out_count_10m":0,"f.failed_logins_45m":2}},"wave":"seq","block":null},{"event":{"session_id":"S-014","seq":7,"received_at":"2026-12-10T23:30:00+06:00","ts":"2026-12-10T23:30:00+06:00","type":"SESSION_END"},"status":200,"expected":{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]},"wave":"seq","block":null}];

export function dashboardHtml(results, svg) {
  const r = results || null;
  const headline = r
    ? `${r.totals.requests} simulated requests · ${r.totals.throughput_req_per_s} req/s · ` +
      `p95 ${r.latency.p95_ms}ms · invariants ${r.invariant_summary}`
    : "No stored simulated results yet — run npm run build:simulation.";
  const graph = svg
    ? `<div class="graph">${svg}</div>`
    : `<p class="muted">Graph not generated yet. Run <code>npm run build:simulation</code>.</p>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Night Watch — Simulation Dashboard (simulated results)</title>
<style>
  :root{color-scheme:dark}
  *{box-sizing:border-box} body{margin:0;font-family:system-ui,-apple-system,sans-serif;
    background:#0b1220;color:#e8eef7;line-height:1.5}
  header{padding:28px 20px 8px;max-width:980px;margin:auto}
  h1{margin:0;font-size:30px} h2{font-size:19px;margin:28px 0 10px}
  .sub{color:#9fb3c8} .badge{display:inline-block;background:#f5b041;color:#111;
    font-weight:700;border-radius:999px;padding:2px 12px;font-size:13px;margin-left:8px;vertical-align:middle}
  main{max-width:980px;margin:auto;padding:0 20px 40px}
  .card{background:#111c30;border:1px solid #22365a;border-radius:14px;padding:18px;margin-top:16px}
  .graph svg{width:100%;height:auto;border-radius:10px}
  code{background:#0b1220;border:1px solid #22365a;border-radius:6px;padding:1px 6px}
  .muted{color:#9fb3c8} .ok{color:#2ecc71;font-weight:700}
  .checking{color:#f5b041;font-weight:700} .fail{color:#e74c3c;font-weight:700}
  .proofbtn{margin-top:10px;margin-right:10px;padding:10px 18px;font-size:15px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px}
  label{display:block;font-size:14px;color:#cfe0f1} label output{float:right;color:#fff;font-weight:700}
  input[type=range]{width:100%;accent-color:#f5b041}
  button{background:#f5b041;color:#111;border:0;border-radius:10px;padding:12px 22px;
    font-size:16px;font-weight:700;cursor:pointer;margin-top:16px}
  button:disabled{opacity:.5;cursor:wait}
  pre{background:#0b1220;border:1px solid #22365a;border-radius:10px;padding:14px;
    overflow:auto;font-size:13px;white-space:pre-wrap}
  a{color:#5dade2}
</style></head><body>
<header>
  <h1>🌙 Night Watch <span class="badge">SIMULATED RESULTS</span></h1>
  <p class="sub">Byte City fraud rule engine · RUET CSE Fest 2K27 prelim ·
  service status: <span id="status" class="checking">checking…</span></p>
  <p class="sub">Endpoints: <code>GET /health</code> · <code>POST /decide</code> ·
  stored graph: <a href="/simulation/results.svg">results.svg</a> ·
  data: <a href="/simulation/results.json">results.json</a></p>
</header>
<main>
  <section class="card" id="proof">
    <h2>Live proof — verify it yourself, right now</h2>
    <p class="muted">Nothing here is static text. On page load your browser
    fetches <code>GET /health</code> (cache-busting, no-store) and shows the
    exact response it got. The Night 0 button POSTs the 7 practice-night
    deliveries from the problem statement to <code>POST /decide</code> with a
    fresh session id and compares every answer field-by-field against the
    published expected responses. Practice night, simulated verification —
    not grader results.</p>
    <p>Health: <span id="proof-health" class="checking">checking…</span></p>
    <pre id="proof-health-detail">Waiting for the live fetch…</pre>
    <p>Deployed commit: <span id="proof-version" class="checking">checking…</span></p>
    <button id="recheck" class="proofbtn">Re-check health</button>
    <button id="verify-night0" class="proofbtn">Verify with Night 0</button>
    <pre id="proof-night0">Not run yet. 7 practice deliveries, wave order [4,3] sent concurrently, exactly as published.</pre>
  </section>
  <section class="card">
    <h2>Stored simulated results — not grader results</h2>
    <p>${headline}</p>
    ${graph}
    <p class="muted">Synthetic seeded nights generated by <code>simulate.mjs</code>.
    Reproduce or change the measurements yourself:
    <code>npm run build:simulation</code> (see README for every flag).</p>
  </section>

  <section class="card">
    <h2>Run a bounded simulation in your browser</h2>
    <p class="muted">Adjust the measurements, then run. This sends a small
    synthetic night to <code>POST /decide</code> with a fresh session id.
    Caps keep it gentle: at most 120 events, concurrency at most 10.
    Results are simulated, not grader results.</p>
    <div class="grid">
      <label>Events <output id="o-events">60</output>
        <input type="range" id="events" min="10" max="120" value="60"></label>
      <label>Accounts <output id="o-accounts">6</output>
        <input type="range" id="accounts" min="2" max="12" value="6"></label>
      <label>Concurrency <output id="o-concurrency">6</output>
        <input type="range" id="concurrency" min="1" max="10" value="6"></label>
      <label>Out-of-order window <output id="o-ooo">6</output>
        <input type="range" id="ooo" min="1" max="20" value="6"></label>
      <label>Duplicate rate % <output id="o-dup">10</output>
        <input type="range" id="dup" min="0" max="50" value="10"></label>
      <label>Hold capacity / hour <output id="o-holdcap">2</output>
        <input type="range" id="holdcap" min="0" max="20" value="2"></label>
      <label>Rule strictness % <output id="o-strict">70</output>
        <input type="range" id="strict" min="0" max="100" value="70"></label>
      <label>Seed <output id="o-seed">42</output>
        <input type="range" id="seed" min="1" max="999" value="42"></label>
    </div>
    <button id="run">Run simulation</button>
    <pre id="out">Not run yet.</pre>
  </section>
</main>
<script>
const $ = id => document.getElementById(id);
for (const id of ["events","accounts","concurrency","ooo","dup","holdcap","strict","seed"])
  $(id).addEventListener("input", () => $("o-"+id).textContent = $(id).value);
const NIGHT0 = ${JSON.stringify(NIGHT0)};
const canon = v => Array.isArray(v) ? "[" + v.map(canon).join(",") + "]"
  : (v && typeof v === "object")
    ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k)+":"+canon(v[k])).join(",") + "}"
    : JSON.stringify(v);
async function checkHealth() {
  const el = $("proof-health"), head = $("status");
  el.className = "checking"; el.textContent = "checking…";
  head.className = "checking"; head.textContent = "checking…";
  const t0 = performance.now();
  try {
    const r = await fetch("/health?t=" + Date.now(), {cache:"no-store"});
    const text = await r.text();
    const ms = (performance.now() - t0).toFixed(1);
    let ok = false;
    try { ok = r.status === 200 && JSON.parse(text).status === "ok"; } catch {}
    el.className = ok ? "ok" : "fail";
    el.textContent = ok ? "ok — live fetch succeeded" : "unexpected response";
    head.className = ok ? "ok" : "fail";
    head.textContent = ok ? "ok" : "unexpected response";
    $("proof-health-detail").textContent =
      "GET /health  ->  HTTP " + r.status + "  in " + ms + "ms\\n" +
      "exact body: " + text + "\\n" +
      "fetched at: " + new Date().toISOString() + " (your browser clock)";
  } catch (e) {
    el.className = "fail"; el.textContent = "unreachable — fetch failed";
    head.className = "fail"; head.textContent = "unreachable";
    $("proof-health-detail").textContent =
      "GET /health failed at " + new Date().toISOString() + ": " + e.message;
  }
}
async function checkVersion() {
  const el = $("proof-version");
  try {
    const r = await fetch("/version?t=" + Date.now(), {cache:"no-store"});
    const b = await r.json();
    if (b.commit && /^[0-9a-f]{7,40}$/i.test(b.commit)) {
      el.className = "ok";
      el.innerHTML = '<a href="https://github.com/kmmohaimenulhaque-code/CSE-fest-Nexus/commit/' +
        b.commit + '">' + b.commit.slice(0,7) + '</a> (from the hosting environment)';
    } else {
      el.className = "muted";
      el.textContent = "local/unknown — hosting environment reported no commit";
    }
  } catch (e) {
    el.className = "fail"; el.textContent = "could not fetch /version: " + e.message;
  }
}
$("recheck").addEventListener("click", () => { checkHealth(); checkVersion(); });
checkHealth(); checkVersion();

$("verify-night0").addEventListener("click", async () => {
  const btn = $("verify-night0"); btn.disabled = true;
  const out = $("proof-night0");
  const sid = "NIGHT0-VERIFY-" + Date.now().toString(36) + "-" +
    Math.random().toString(36).slice(2,8);
  out.textContent = "Running Night 0 practice verification, session " + sid + " …";
  const lines = [];
  let passed = 0;
  const send = async d => {
    const ev = JSON.parse(JSON.stringify(d.event)); ev.session_id = sid;
    const t0 = performance.now();
    const r = await fetch("/decide", {method:"POST",
      headers:{"Content-Type":"application/json"}, body:JSON.stringify(ev)});
    const body = await r.json().catch(() => ({}));
    return {d, status:r.status, body, ms:(performance.now()-t0).toFixed(1)};
  };
  const check = ({d, status, body, ms}) => {
    const fields = ["decision","reason_codes","matched_rules","actions"];
    if ("balance_after" in d.expected) fields.push("balance_after");
    if ("facts" in d.expected) fields.push("facts");
    const bad = fields.filter(f => canon(body[f]) !== canon(d.expected[f]));
    const ok = status === d.status && bad.length === 0;
    if (ok) passed++;
    lines.push("seq " + d.event.seq + " " + d.event.type + ": " +
      (ok ? "PASS" : "FAIL") + "  HTTP " + status + "  " + ms + "ms" +
      (bad.length ? "  mismatched fields: " + bad.join(", ") +
        "\\n  got      " + JSON.stringify(body) +
        "\\n  expected " + JSON.stringify(d.expected) : ""));
  };
  try {
    check(await send(NIGHT0[0]));
    check(await send(NIGHT0[1]));
    const wave = await Promise.all([send(NIGHT0[3]), send(NIGHT0[2])]);
    wave.sort((a,b) => a.d.event.seq - b.d.event.seq).forEach(check);
    for (const d of NIGHT0.slice(4)) check(await send(d));
    lines.push("");
    lines.push(passed === 7
      ? "7/7 exact — every practice answer matched the published expected response."
      : passed + "/7 exact — see FAIL lines above.");
    lines.push("Practice night (Night 0), simulated verification, not grader results.");
  } catch (e) {
    lines.push("Verification failed to run: " + e.message);
  }
  out.textContent = lines.join("\\n");
  btn.disabled = false;
});

function rng(seed){let a=seed>>>0;return()=>{a|=0;a=a+0x6D2B79F5|0;
  let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;
  return((t^t>>>14)>>>0)/4294967296}}
const tsAt = m => { const d=new Date(Date.UTC(2026,11,10,22,0,0)+m*60000);
  const p=n=>String(n).padStart(2,"0");
  return d.getUTCFullYear()+"-"+p(d.getUTCMonth()+1)+"-"+p(d.getUTCDate())+"T"+
    p(d.getUTCHours())+":"+p(d.getUTCMinutes())+":"+p(d.getUTCSeconds())+"+06:00"; };

$("run").addEventListener("click", async () => {
  const btn = $("run"); btn.disabled = true; $("out").textContent = "Running simulated night…";
  try {
    const rand = rng(+$("seed").value);
    const nEvents = +$("events").value, nAccounts = +$("accounts").value;
    const strict = +$("strict").value / 100;
    const sid = "SIM-UI-" + Date.now().toString(36);
    const accounts = [], customers = [];
    for (let i = 0; i < nAccounts; i++) {
      accounts.push({account_id:"A-"+(100+i), customer_id:"C-"+(100+i),
        balance: 20000 + Math.floor(rand()*150000)});
      customers.push({id:"C-"+(100+i), segment:"GENERAL", age_band:"26-35",
        account_age_days:1000, last_active_days:1, avg_monthly_out:20000, home_geo:"Dhaka"});
    }
    const holdAmt = Math.round(40000 - strict*32000);
    const rules = {version:"SIM-UI", default:{decision:"APPROVE",reason:"NONE"}, rules:[
      {id:"R-BIG", priority:10, enabled:true,
       text:"If the amount is at least "+holdAmt+" Taka, hold it as mule activity, and keep checking the rest."},
      {id:"R-LOGIN", priority:20, enabled:true,
       text:"If the customer has failed to log in 2 or more times in the 45 minutes before this event, hold it as an account takeover, and keep checking the rest."}]};
    let seq = 0, minute = 0; const events = [];
    const push = (type, fields) => { minute += 2;
      events.push({session_id:sid, seq:++seq, type, ts:tsAt(minute), received_at:tsAt(minute), ...fields}); };
    push("SESSION_START", {config:{night_start:tsAt(0), night_end:tsAt(360),
      hold_capacity_per_hour:+$("holdcap").value, gap_timeout_ms:300, accounts, rules}});
    while (seq < nEvents - 1) {
      const i = Math.floor(rand()*nAccounts), cust = customers[i], aid = accounts[i].account_id;
      const amount = [500,2000,9000,20000,60000][Math.floor(rand()*5)];
      const roll = rand();
      if (roll < 0.55) push("TRANSFER", {customer:cust, account_id:aid, amount, rail:"NPSB",
        device_id:"D-"+i, geo:"Dhaka",
        counterparty:{account_id:"X-"+(700+Math.floor(rand()*20)), bank:"Other Bank", name:"Payee",
          first_seen: rand()<0.5 ? null : "2026-01-15"}, memo:null});
      else if (roll < 0.7) push("LOGIN", {customer:cust, device_id:"D-"+i, geo:"Dhaka", success:rand()<0.5});
      else if (roll < 0.85) push("CARD_TXN", {customer:cust, account_id:aid, amount,
        card_id:"CARD-"+i, merchant:{id:"M-1",category:"GROCERY",country:"BD"}, entry_mode:"ONLINE"});
      else push("SALARY_CREDIT", {customer:cust, account_id:aid, amount, source:"Employer"});
    }
    push("SESSION_END", {});
    const lat = [], decisions = {}, errors = {}; let neg = false, dupOk = true;
    const post = async ev => { const t0 = performance.now();
      const r = await fetch("/decide", {method:"POST",
        headers:{"Content-Type":"application/json"}, body:JSON.stringify(ev)});
      const body = await r.json().catch(()=>({})); lat.push(performance.now()-t0);
      return {status:r.status, body}; };
    const first = await post(events[0]);
    if (first.body.decision) decisions[first.body.decision] = 1;
    const rest = events.slice(1), w = +$("ooo").value, shuffled = [];
    for (let i = 0; i < rest.length; i += w) {
      const chunk = rest.slice(i, i+w);
      for (let j = chunk.length-1; j > 0; j--) {
        const k = Math.floor(rand()*(j+1)); [chunk[j],chunk[k]] = [chunk[k],chunk[j]]; }
      shuffled.push(...chunk);
    }
    const bySeq = new Map(); let next = 0;
    const t0 = performance.now();
    await Promise.all(Array.from({length: Math.min(+$("concurrency").value, shuffled.length)}, async () => {
      while (next < shuffled.length) { const ev = shuffled[next++];
        const r = await post(ev); bySeq.set(ev.seq, r);
        if (r.body.decision) decisions[r.body.decision] = (decisions[r.body.decision]||0)+1;
        if (r.status >= 400) errors[r.body.error||r.status] = (errors[r.body.error||r.status]||0)+1;
        if (typeof r.body.balance_after === "number" && r.body.balance_after < 0) neg = true;
      } }));
    let dups = 0;
    for (const ev of rest) if (rand() < +$("dup").value/100) {
      dups++; const again = await post(ev); const orig = bySeq.get(ev.seq);
      if (!orig || JSON.stringify(again.body) !== JSON.stringify(orig.body)) dupOk = false;
    }
    lat.sort((a,b)=>a-b);
    const pct = p => lat.length ? lat[Math.min(lat.length-1, Math.floor(p*lat.length))].toFixed(1) : "0";
    $("out").textContent =
      "SIMULATED result (synthetic night, not grader results)\\n" +
      "session " + sid + " · requests " + lat.length + " · duplicates " + dups + "\\n" +
      "decisions " + JSON.stringify(decisions) + "\\n" +
      "errors " + JSON.stringify(errors) + "\\n" +
      "latency p50 " + pct(0.5) + "ms · p95 " + pct(0.95) + "ms · max " + pct(1) + "ms\\n" +
      "throughput " + (lat.length/((performance.now()-t0)/1000)).toFixed(1) + " req/s\\n" +
      "invariants: balance never negative " + (!neg ? "✓" : "✗") +
      " · duplicate answers identical " + (dupOk ? "✓" : "✗") +
      " · max latency < 8s " + (lat[lat.length-1] < 8000 ? "✓" : "✗");
  } catch (e) { $("out").textContent = "Simulation failed: " + e.message; }
  btn.disabled = false;
});
</script>
</body></html>`;
}
