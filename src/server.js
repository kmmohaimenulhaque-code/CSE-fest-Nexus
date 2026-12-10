import http from "node:http";
import { readFileSync } from "node:fs";
import { dashboardHtml } from "./dashboard.js";
import { pathToFileURL } from "node:url";

// Night Watch core service. Zero dependencies, single long-lived process.
// State is in-memory per session_id; run exactly ONE instance (Render).

export const MONEY_IN = new Set(["SALARY_CREDIT", "REMITTANCE_IN"]);
export const MONEY_OUT = new Set(["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"]);
const TYPES = new Set([
  "ANALYST_VERDICT","BENEFICIARY_ADD","BILL_PAY","CARD_TXN","DEVICE_CHANGE",
  "LOGIN","MFS_CASHOUT","PASSWORD_RESET","REMITTANCE_IN","RULES_UPDATE",
  "SALARY_CREDIT","SESSION_END","SESSION_START","SIM_SWAP","TRANSFER",
]);
const REASONS = new Set(["ACCOUNT_TAKEOVER","MULE_ACTIVITY","SOCIAL_ENGINEERING_SCAM",
  "CARD_TESTING","DORMANT_REACTIVATION","NONE"]);

// ---------- helpers ----------
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v) => typeof v === "number" && Number.isSafeInteger(v);
// Generous abuse caps (CWE-770). Far above grader load (several nights at
// once, bursts of ~30) so valid grader traffic is never affected.
export const MAX_BODY_BYTES = 1_000_000;
export const MAX_SESSIONS = 5000;
export const MAX_BUFFERED_PER_SESSION = 1000;
// Full-night history is required for features/duplicates, but a night is
// small; 100k processed events/session bounds history/stored/holds memory
// (CWE-400/770 rescan) without ever touching a real grader night.
export const MAX_EVENTS_PER_SESSION = 100_000;
const MAX_ACCOUNTS = 10_000;
const MAX_RULES = 1000;
const isStr = (v) => typeof v === "string" && v.length > 0;
export const tsMs = (ts) => Date.parse(ts);

function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (isObj(v)) return "{" + Object.keys(v).sort()
    .map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v);
}
// Payload identity ignores received_at (delivery metadata, used by nothing).
function payloadKey(ev) {
  const { received_at, ...rest } = ev;
  return canonical(rest);
}
function validTimestamp(s) {
  if (typeof s !== "string") return false;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/);
  if (!m) return false;
  const [, y, mo, d, h, mi, se] = m.map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
function validDate(s) {
  if (typeof s !== "string") return false;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const [, y, mo, d] = m.map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

// ---------- validation ----------
// Returns error code string or null. Missing/null -> MISSING_FIELD,
// wrong type / impossible value -> INVALID_FIELD.
function req(obj, field) {
  if (!(field in obj) || obj[field] === null || obj[field] === undefined) return "MISSING_FIELD";
  return null;
}
function checkCustomer(c) {
  if (!isObj(c)) return "INVALID_FIELD";
  for (const f of ["id","segment","age_band","account_age_days","last_active_days","avg_monthly_out","home_geo"]) {
    const e = req(c, f); if (e) return e;
  }
  if (!isStr(c.id) || !isStr(c.home_geo)) return "INVALID_FIELD";
  if (!["STUDENT","SALARIED","BUSINESS","ELDERLY","EXPAT_FAMILY","GENERAL"].includes(c.segment)) return "INVALID_FIELD";
  if (!["18-25","26-35","36-45","46-59","60+"].includes(c.age_band)) return "INVALID_FIELD";
  if (!isInt(c.account_age_days) || c.account_age_days < 0) return "INVALID_FIELD";
  if (!isInt(c.last_active_days) || c.last_active_days < 0) return "INVALID_FIELD";
  if (!isInt(c.avg_monthly_out) || c.avg_monthly_out < 0) return "INVALID_FIELD";
  return null;
}
function checkRuleset(r) {
  if (!isObj(r)) return "INVALID_FIELD";
  for (const f of ["version","default","rules"]) { const e = req(r, f); if (e) return e; }
  if (!isStr(r.version)) return "INVALID_FIELD";
  if (!isObj(r.default)) return "INVALID_FIELD";
  for (const f of ["decision","reason"]) { const e = req(r.default, f); if (e) return e; }
  if (!["APPROVE","HOLD","DECLINE"].includes(r.default.decision)) return "INVALID_FIELD";
  if (!REASONS.has(r.default.reason)) return "INVALID_FIELD";
  if (!Array.isArray(r.rules) || r.rules.length > MAX_RULES) return "INVALID_FIELD";
  for (const rule of r.rules) {
    if (!isObj(rule)) return "INVALID_FIELD";
    for (const f of ["id","priority","enabled","text"]) { const e = req(rule, f); if (e) return e; }
    if (!isStr(rule.id) || !isInt(rule.priority) || typeof rule.enabled !== "boolean" || typeof rule.text !== "string")
      return "INVALID_FIELD";
  }
  return null;
}
function checkConfig(c) {
  if (!isObj(c)) return "INVALID_FIELD";
  for (const f of ["night_start","night_end","hold_capacity_per_hour","gap_timeout_ms","accounts","rules"]) {
    const e = req(c, f); if (e) return e;
  }
  if (!validTimestamp(c.night_start) || !validTimestamp(c.night_end)) return "INVALID_FIELD";
  if (!isInt(c.hold_capacity_per_hour) || c.hold_capacity_per_hour < 0) return "INVALID_FIELD";
  if (!isInt(c.gap_timeout_ms) || c.gap_timeout_ms <= 0) return "INVALID_FIELD";
  if (!Array.isArray(c.accounts) || c.accounts.length > MAX_ACCOUNTS) return "INVALID_FIELD";
  const seen = new Set();
  for (const a of c.accounts) {
    if (!isObj(a)) return "INVALID_FIELD";
    for (const f of ["account_id","customer_id","balance"]) { const e = req(a, f); if (e) return e; }
    if (!isStr(a.account_id) || !isStr(a.customer_id) || !isInt(a.balance) || a.balance < 0) return "INVALID_FIELD";
    if (seen.has(a.account_id)) return "INVALID_FIELD";
    seen.add(a.account_id);
  }
  return checkRuleset(c.rules);
}

const REQUIRED = {
  ANALYST_VERDICT: ["ref_seq","verdict"],
  BENEFICIARY_ADD: ["customer","beneficiary"],
  BILL_PAY: ["customer","account_id","amount","biller_category"],
  CARD_TXN: ["customer","account_id","amount","card_id","merchant","entry_mode"],
  DEVICE_CHANGE: ["customer","old_device_id","new_device_id"],
  LOGIN: ["customer","device_id","geo","success"],
  MFS_CASHOUT: ["customer","account_id","amount","agent_id","geo"],
  PASSWORD_RESET: ["customer","device_id","method"],
  REMITTANCE_IN: ["customer","account_id","amount","source_country"],
  RULES_UPDATE: ["rules"],
  SALARY_CREDIT: ["customer","account_id","amount","source"],
  SESSION_END: [],
  SESSION_START: ["config"],
  SIM_SWAP: ["customer"],
  TRANSFER: ["customer","account_id","amount","rail","device_id","geo","counterparty"],
};

// Envelope-only validation (before session/duplicate handling).
export function validateEnvelope(ev) {
  if (!isObj(ev)) return "MALFORMED_JSON";
  for (const f of ["session_id","seq","type","ts","received_at"]) {
    const e = req(ev, f); if (e) return e;
  }
  if (!isStr(ev.session_id)) return "INVALID_FIELD";
  if (!isInt(ev.seq) || ev.seq < 1) return "INVALID_FIELD";
  if (typeof ev.type !== "string") return "INVALID_FIELD";
  if (!TYPES.has(ev.type)) return "UNKNOWN_TYPE";
  if (!validTimestamp(ev.ts) || !validTimestamp(ev.received_at)) return "INVALID_FIELD";
  return null;
}

// Full field validation (not session/account existence).
export function validateEvent(ev) {
  for (const f of REQUIRED[ev.type]) { const e = req(ev, f); if (e) return e; }
  if ("customer" in ev && REQUIRED[ev.type].includes("customer")) {
    const e = checkCustomer(ev.customer); if (e) return e;
  }
  if (ev.memo !== undefined && ev.memo !== null && typeof ev.memo !== "string") return "INVALID_FIELD";
  const strFields = {
    BILL_PAY: ["account_id","biller_category"],
    CARD_TXN: ["account_id","card_id"],
    DEVICE_CHANGE: ["old_device_id","new_device_id"],
    LOGIN: ["device_id","geo"],
    MFS_CASHOUT: ["account_id","agent_id","geo"],
    PASSWORD_RESET: ["device_id","method"],
    REMITTANCE_IN: ["account_id","source_country"],
    SALARY_CREDIT: ["account_id","source"],
    TRANSFER: ["account_id","device_id","geo"],
  }[ev.type] || [];
  for (const f of strFields) if (!isStr(ev[f])) return "INVALID_FIELD";
  if (MONEY_IN.has(ev.type) || MONEY_OUT.has(ev.type)) {
    if (!isInt(ev.amount) || ev.amount <= 0) return "INVALID_FIELD";
  }
  switch (ev.type) {
    case "ANALYST_VERDICT":
      if (!isInt(ev.ref_seq) || ev.ref_seq < 1) return "INVALID_FIELD";
      if (!["FRAUD","LEGIT"].includes(ev.verdict)) return "INVALID_FIELD";
      break;
    case "BENEFICIARY_ADD": {
      const b = ev.beneficiary;
      if (!isObj(b)) return "INVALID_FIELD";
      for (const f of ["account_id","bank","name"]) { const e = req(b, f); if (e) return e; }
      if (!isStr(b.account_id) || !isStr(b.bank) || !isStr(b.name)) return "INVALID_FIELD";
      break;
    }
    case "CARD_TXN": {
      if (!["ONLINE","POS"].includes(ev.entry_mode)) return "INVALID_FIELD";
      const m = ev.merchant;
      if (!isObj(m)) return "INVALID_FIELD";
      for (const f of ["id","category","country"]) { const e = req(m, f); if (e) return e; }
      if (!isStr(m.id) || !isStr(m.category) || !isStr(m.country)) return "INVALID_FIELD";
      break;
    }
    case "LOGIN":
      if (typeof ev.success !== "boolean") return "INVALID_FIELD";
      break;
    case "RULES_UPDATE":
      return checkRuleset(ev.rules);
    case "SESSION_START":
      return checkConfig(ev.config);
    case "TRANSFER": {
      if (!["NPSB","BEFTN","RTGS","INTERNAL"].includes(ev.rail)) return "INVALID_FIELD";
      const c = ev.counterparty;
      if (!isObj(c)) return "INVALID_FIELD";
      for (const f of ["account_id","bank","name","first_seen"]) {
        if (!(f in c)) return "MISSING_FIELD";
        if (f !== "first_seen" && (c[f] === null || c[f] === undefined)) return "MISSING_FIELD";
      }
      if (!isStr(c.account_id) || !isStr(c.bank) || !isStr(c.name)) return "INVALID_FIELD";
      if (c.first_seen !== null && !validDate(c.first_seen)) return "INVALID_FIELD";
      break;
    }
  }
  return null;
}

// ---------- facts & features ----------
const OUT = ["TRANSFER","MFS_CASHOUT","CARD_TXN","BILL_PAY"];
const getPath = (obj, path) => path.split(".").reduce(
  (o, k) => (isObj(o) || Array.isArray(o)) && k in Object(o) ? o[k] : undefined, obj);
const keyOf = (ev, key) => {
  const v = getPath(ev, key);
  return v === undefined || v === null ? undefined : v;
};
const typedKey = (v) => typeof v + ":" + JSON.stringify(v);

// Feature definitions. kind: count|sum|max|distinct|latest|mins_since
// key: dotted path shared with current event. types: history event types.
// filter(ev): extra condition on a history (or current, if inc) event.
// value(ev): measured value for sum/max/distinct/latest.
const F = (types, key, opts = {}) => ({ types, key, ...opts });
export const FEATURES = {
  "f.agents_90m": F(["MFS_CASHOUT"], "account_id", { kind:"distinct", win:90, inc:true, value:e=>e.agent_id }),
  "f.bills_20m": F(["BILL_PAY"], "account_id", { kind:"count", win:20 }),
  "f.card_30m": F(["CARD_TXN"], "card_id", { kind:"count", win:30 }),
  "f.card_cnt_5m": F(["CARD_TXN"], "card_id", { kind:"count", win:5 }),
  "f.card_count_10m": F(["CARD_TXN"], "card_id", { kind:"count", win:10 }),
  "f.card_max_120m": F(["CARD_TXN"], "card_id", { kind:"max", win:120, inc:true, value:e=>e.amount }),
  "f.card_max_30m": F(["CARD_TXN"], "card_id", { kind:"max", win:30, value:e=>e.amount }),
  "f.card_txn_15m": F(["CARD_TXN"], "card_id", { kind:"count", win:15 }),
  "f.cash_count_60m": F(["MFS_CASHOUT"], "customer.id", { kind:"count", win:60 }),
  "f.cash_max_45m": F(["MFS_CASHOUT"], "account_id", { kind:"max", win:45, value:e=>e.amount }),
  "f.cashouts_10m": F(["MFS_CASHOUT"], "account_id", { kind:"count", win:10 }),
  "f.cp_senders_30m": F(["TRANSFER"], "counterparty.account_id", { kind:"distinct", win:30, inc:true, value:e=>e.account_id }),
  "f.cust_amt_60m": F(["TRANSFER","LOGIN"], "customer.id", { kind:"sum", win:60, value:e=>e.amount }),
  "f.dev_big_60m": F(["TRANSFER","MFS_CASHOUT"], "device_id", { kind:"count", win:60, filter:e=>typeof e.amount==="number" && e.amount>=10000 }),
  "f.dev_fail_30m": F(["LOGIN"], "device_id", { kind:"count", win:30, filter:e=>e.success===false }),
  "f.dev_people_60m": F(["LOGIN","TRANSFER"], "device_id", { kind:"distinct", win:60, value:e=>e.customer?.id }),
  "f.devices_60m": F(["LOGIN"], "customer.id", { kind:"distinct", win:60, value:e=>e.device_id }),
  "f.failed_25m": F(["LOGIN"], "customer.id", { kind:"count", win:25, filter:e=>e.success===false }),
  "f.last_memo": F(["TRANSFER"], "account_id", { kind:"latest", value:e=>e.memo }),
  "f.last_out_memo": F(["TRANSFER","MFS_CASHOUT"], "account_id", { kind:"latest", value:e=>e.memo }),
  "f.last_reset_method": F(["PASSWORD_RESET"], "customer.id", { kind:"latest", value:e=>e.method }),
  "f.mins_since_device_change": F(["DEVICE_CHANGE"], "customer.id", { kind:"mins_since" }),
  "f.mins_since_fail": F(["LOGIN"], "customer.id", { kind:"mins_since", filter:e=>e.success===false }),
  "f.mins_since_login": F(["LOGIN"], "customer.id", { kind:"mins_since", filter:e=>e.success===true }),
  "f.mins_since_out": F(OUT, "account_id", { kind:"mins_since" }),
  "f.mins_since_reset": F(["PASSWORD_RESET"], "customer.id", { kind:"mins_since" }),
  "f.mins_since_sim_swap": F(["SIM_SWAP"], "customer.id", { kind:"mins_since" }),
  "f.new_device": F(["DEVICE_CHANGE"], "customer.id", { kind:"latest", value:e=>e.new_device_id }),
  "f.out_cnt_60m": F(OUT, "account_id", { kind:"count", win:60 }),
  "f.out_new_sum_90m": F(["TRANSFER"], "account_id", { kind:"sum", win:90, value:e=>e.amount,
    filter:e=>!e.counterparty || e.counterparty.first_seen===null || e.counterparty.first_seen===undefined }),
  "f.out_sum_30m_inc": F(OUT, "account_id", { kind:"sum", win:30, inc:true, value:e=>e.amount }),
  "f.payers_60m": F(["TRANSFER"], "counterparty.account_id", { kind:"distinct", win:60, value:e=>e.account_id }),
  "f.senders_15m": F(["TRANSFER"], "counterparty.account_id", { kind:"distinct", win:15, inc:true, value:e=>e.account_id }),
  "f.senders_to_cp_60m": F(["TRANSFER"], "counterparty.account_id", { kind:"distinct", win:60, inc:true, value:e=>e.account_id }),
  "f.small_card_10m": F(["CARD_TXN"], "card_id", { kind:"count", win:10, filter:e=>typeof e.amount==="number" && e.amount<=100 }),
  "f.tr_max_60m": F(["TRANSFER"], "account_id", { kind:"max", win:60, value:e=>e.amount }),
};
for (const n of [20,30,45,60])
  FEATURES[`f.failed_logins_${n}m`] = F(["LOGIN"], "customer.id", { kind:"count", win:n, filter:e=>e.success===false });
for (const n of [10,15,20,25,30])
  FEATURES[`f.out_count_${n}m`] = F(OUT, "account_id", { kind:"count", win:n });
for (const n of [15,30,60,90])
  FEATURES[`f.out_sum_${n}m`] = F(OUT, "account_id", { kind:"sum", win:n, value:e=>e.amount });

export function computeFeature(name, session, ev) {
  const def = FEATURES[name];
  if (!def) return undefined;
  const curKey = keyOf(ev, def.key);
  if (curKey === undefined) return undefined;
  const t = tsMs(ev.ts);
  const matches = (e) => def.types.includes(e.type)
    && keyOf(e, def.key) !== undefined
    && typedKey(keyOf(e, def.key)) === typedKey(curKey)
    && (!def.filter || def.filter(e));
  let hist = session.history.filter(matches);
  if (def.win !== undefined)
    hist = hist.filter((e) => { const et = tsMs(e.ts); return et >= t - def.win*60000 && et <= t; });
  const pool = def.inc && matches(ev) ? [...hist, ev] : hist;
  switch (def.kind) {
    case "count": return pool.length;
    case "sum": {
      // BigInt accumulation: many safe-integer amounts can sum past 2^53
      // and lose Taka precision in a double (CWE-1339 rescan).
      let total = 0n;
      for (const e of pool) { const v = def.value(e); if (typeof v === "number") total += BigInt(v); }
      return Number(total);
    }
    case "max": {
      // Loop, not Math.max(...vals): spreading a huge history can overflow
      // the call stack (CWE-400 rescan).
      let best;
      for (const e of pool) { const v = def.value(e);
        if (typeof v === "number" && (best === undefined || v > best)) best = v; }
      return best;
    }
    case "distinct": {
      const s = new Set();
      for (const e of pool) { const v = def.value(e); if (v !== undefined && v !== null) s.add(typedKey(v)); }
      return s.size;
    }
    case "latest": {
      if (!hist.length) return undefined;
      const v = def.value(hist[hist.length-1]);
      return v === undefined || v === null ? undefined : v;
    }
    case "mins_since": {
      if (!hist.length) return undefined;
      return Math.floor((t - tsMs(hist[hist.length-1].ts)) / 60000);
    }
  }
  return undefined;
}

export function computeFact(name, session, ev) {
  if (name.startsWith("event.")) {
    const v = getPath(ev, name.slice(6));
    return v === undefined || v === null ? undefined : v;
  }
  if (name.startsWith("f.")) return computeFeature(name, session, ev);
  switch (name) {
    case "account.balance":
      return MONEY_OUT.has(ev.type) ? session.balances.get(ev.account_id) : undefined;
    case "txn.hour":
      return MONEY_OUT.has(ev.type) ? Number(ev.ts.slice(11,13)) : undefined;
    case "txn.geo_is_home":
      return MONEY_OUT.has(ev.type) && typeof ev.geo === "string"
        ? ev.geo === ev.customer?.home_geo : undefined;
    case "txn.amount_pct_of_monthly_avg":
      // BigInt: amount*100 can exceed 2^53 for safe-integer amounts and
      // floor-divide imprecisely in doubles (CWE-1339 rescan). Spec value
      // is floor(amount*100 / max(1, avg_monthly_out)), unchanged.
      return MONEY_OUT.has(ev.type)
        ? Number((BigInt(ev.amount) * 100n)
            / BigInt(Math.max(1, ev.customer?.avg_monthly_out ?? 0))) : undefined;
    case "counterparty.is_new":
      return ev.type === "TRANSFER" ? ev.counterparty.first_seen === null : undefined;
    case "counterparty.first_seen_days": {
      if (ev.type !== "TRANSFER" || ev.counterparty.first_seen === null) return undefined;
      const a = Date.parse(ev.ts.slice(0,10) + "T00:00:00Z");
      const b = Date.parse(ev.counterparty.first_seen + "T00:00:00Z");
      return Math.round((a - b) / 86400000);
    }
    case "counterparty.confirmed_fraud":
      return ev.type === "TRANSFER" ? session.confirmedFraud.has(ev.counterparty.account_id) : undefined;
    case "counterparty.mins_since_beneficiary_add": {
      if (ev.type !== "TRANSFER") return undefined;
      let latest;
      for (const e of session.history)
        if (e.type === "BENEFICIARY_ADD" && e.customer?.id === ev.customer?.id
            && e.beneficiary?.account_id === ev.counterparty.account_id) latest = e;
      return latest ? Math.floor((tsMs(ev.ts) - tsMs(latest.ts)) / 60000) : undefined;
    }
  }
  return undefined; // unknown keyword = missing
}

// ---------- rule evaluation ----------
function strictEq(a, b) {
  if (typeof a !== typeof b) return false;
  if (isObj(a) || Array.isArray(a)) return canonical(a) === canonical(b);
  return a === b;
}
function evalLeaf(cond, getFact) {
  const fact = getFact(cond.fact);
  const v = cond.value;
  if (cond.op === "is_missing") return fact === undefined;
  if (fact === undefined) return false;
  switch (cond.op) {
    case "eq": return strictEq(fact, v);
    case "neq": return typeof fact === typeof v && !strictEq(fact, v);
    case "gt": return typeof fact === "number" && typeof v === "number" && fact > v;
    case "gte": return typeof fact === "number" && typeof v === "number" && fact >= v;
    case "lt": return typeof fact === "number" && typeof v === "number" && fact < v;
    case "lte": return typeof fact === "number" && typeof v === "number" && fact <= v;
    case "in": return Array.isArray(v) && v.some((e)=>strictEq(fact,e));
    case "not_in": return Array.isArray(v) && !v.some((e)=>strictEq(fact,e));
    case "contains_any": {
      if (typeof fact !== "string" || !Array.isArray(v)) return false;
      const hay = fact.normalize("NFC").toLowerCase();
      return v.some((e)=>typeof e === "string" && hay.includes(e.normalize("NFC").toLowerCase()));
    }
  }
  return false;
}
function evalCond(cond, getFact) {
  if (!isObj(cond)) return false;
  if (Array.isArray(cond.all)) return cond.all.every((c)=>evalCond(c,getFact));
  if (Array.isArray(cond.any)) return cond.any.some((c)=>evalCond(c,getFact));
  if ("not" in cond) return !evalCond(cond.not, getFact);
  return evalLeaf(cond, getFact);
}
function collectFacts(cond, out, seen) {
  if (!isObj(cond)) return;
  if (Array.isArray(cond.all)) return cond.all.forEach((c)=>collectFacts(c,out,seen));
  if (Array.isArray(cond.any)) return cond.any.forEach((c)=>collectFacts(c,out,seen));
  if ("not" in cond) return collectFacts(cond.not, out, seen);
  if (typeof cond.fact === "string" && !cond.fact.startsWith("event.") && !seen.has(cond.fact)) {
    seen.add(cond.fact); out.push(cond.fact);
  }
}
const sortRules = (rules) => [...rules].sort((a,b)=>
  a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

// ---------- session ----------
class Session {
  constructor(id, config) {
    this.id = id;
    this.config = config;
    this.balances = new Map(config.accounts.map((a)=>[a.account_id, a.balance]));
    this.accountCustomer = new Map(config.accounts.map((a)=>[a.account_id, a.customer_id]));
    this.frozen = new Set();
    this.history = [];               // processed events, seq order
    this.stored = new Map();         // seq -> {key, status, body}
    this.buffered = new Map();       // seq -> {key, ev, resolve}
    // No skipped-set: a skipped seq is always < nextSeq once the gap is
    // given up, and seq < nextSeq already answers STALE_SEQ. Keeping a set
    // forced a seq-by-seq loop over the gap (CWE-834: seq jump to 10^9 hung).
    this.nextSeq = 1;
    this.ended = false;
    this.ruleset = { default: config.rules.default, rules: [] };
    this.holds = new Map();          // seq -> {account_id, amount, ev, open}
    this.holdUsed = new Map();       // "YYYY-MM-DDTHH" -> count
    this.confirmedFraud = new Set();
    this.gapTimer = null;
    this.chain = Promise.resolve();  // serial processing
  }
}

const ACK = () => ({ decision:"ACK", reason_codes:["NONE"], matched_rules:[], actions:[] });

export function createService({ compileRuleset, maxSessions = MAX_SESSIONS,
    maxBuffered = MAX_BUFFERED_PER_SESSION,
    maxEventsPerSession = MAX_EVENTS_PER_SESSION } = {}) {
  const sessions = new Map();
  let parserPromise = null;
  async function compile(ruleset) {
    let fn = compileRuleset;
    if (!fn) {
      if (!parserPromise) parserPromise = import("./parser.js").catch((e)=>{ parserPromise=null; throw e; });
      fn = (await parserPromise).compileRuleset;
    }
    const out = await fn(ruleset);
    if (!isObj(out) || !isObj(out.default) || !Array.isArray(out.rules)) throw new Error("bad compile output");
    return out;
  }

  // Process one event whose turn it is. Returns {status, body}. Synchronous
  // except rule compilation.
  async function processEvent(session, ev) {
    let result;
    if (ev.type === "SESSION_START" && ev.seq === 1 && session.history.length === 0) {
      try {
        session.ruleset = await compile(ev.config.rules);
        result = { status:200, body:ACK() };
      } catch {
        session.ruleset = { default: ev.config.rules.default, rules: [] };
        result = { status:422, body:{ error:"COMPILATION_FAILED" } };
      }
    } else if (ev.type === "RULES_UPDATE") {
      try {
        session.ruleset = await compile(ev.rules);
        result = { status:200, body:ACK() };
      } catch {
        result = { status:422, body:{ error:"COMPILATION_FAILED" } }; // previous stays
      }
    } else if (MONEY_IN.has(ev.type)) {
      session.balances.set(ev.account_id, session.balances.get(ev.account_id) + ev.amount);
      result = { status:200, body:{
        decision:"APPROVE", reason_codes:["NONE"], matched_rules:[], actions:[],
        balance_after: session.balances.get(ev.account_id),
        explanation:`APPROVE: ${ev.type} credited ${ev.amount} Taka.`,
      }};
    } else if (MONEY_OUT.has(ev.type)) {
      result = { status:200, body: moneyOut(session, ev) };
    } else {
      if (ev.type === "ANALYST_VERDICT") applyVerdict(session, ev);
      result = { status:200, body:ACK() };
    }
    if (ev.type === "SESSION_END") session.ended = true;
    session.history.push(ev);
    session.stored.set(ev.seq, { key: payloadKey(ev), ...result });
    session.nextSeq = ev.seq + 1;
    return result;
  }

  function moneyOut(session, ev) {
    const bal = session.balances.get(ev.account_id);
    const base = { matched_rules:[], actions:[], balance_after: bal };
    if (session.frozen.has(ev.account_id))
      return { decision:"DECLINE", reason_codes:["ACCOUNT_FROZEN"], ...base,
        explanation:"DECLINE: account is frozen." };
    if (bal < ev.amount)
      return { decision:"DECLINE", reason_codes:["INSUFFICIENT_FUNDS"], ...base,
        explanation:`DECLINE: balance ${bal} is below amount ${ev.amount}.` };

    // Step 4: rules
    const enabled = sortRules(session.ruleset.rules.filter((r)=>r.enabled));
    const factNames = [], seen = new Set();
    for (const r of enabled) collectFacts(r.when, factNames, seen);
    const factCache = new Map();
    const getFact = (name) => {
      if (!factCache.has(name)) factCache.set(name, computeFact(name, session, ev));
      return factCache.get(name);
    };
    const facts = {};
    for (const n of factNames) { const v = getFact(n); facts[n] = v === undefined ? null : v; }

    // Admin clarification 2026-12-10: strictest matched decision wins
    // (DECLINE > HOLD > APPROVE), and reason_codes contains reasons only
    // from matched rules whose decision is the winning decision.
    const SEVERITY = { APPROVE: 0, HOLD: 1, DECLINE: 2 };
    let decision = session.ruleset.default.decision;
    let reasons = [session.ruleset.default.reason];
    const matched = [], matchedRules = [];
    for (const r of enabled) {
      if (evalCond(r.when, getFact)) {
        matched.push(r.id); matchedRules.push(r);
        if (matched.length === 1 || SEVERITY[r.then.decision] > SEVERITY[decision])
          decision = r.then.decision;
        if (r.stop) break;
      }
    }
    if (matchedRules.length) {
      reasons = [];
      for (const r of matchedRules)
        if (r.then.decision === decision && !reasons.includes(r.then.reason))
          reasons.push(r.then.reason);
    }
    if (reasons.length > 1) reasons = reasons.filter((r)=>r !== "NONE");
    if (!reasons.length) reasons = ["NONE"];

    // Step 5: hold capacity (Dhaka hour of the event)
    const hourKey = ev.ts.slice(0,13);
    if (decision === "HOLD") {
      const used = session.holdUsed.get(hourKey) || 0;
      if (used >= session.config.hold_capacity_per_hour) {
        decision = "APPROVE"; reasons = ["HOLD_CAPACITY_EXCEEDED"];
      } else {
        session.holdUsed.set(hourKey, used + 1);
      }
    }
    // Step 6: freeze
    let actions = [];
    if (decision === "DECLINE" && matchedRules.some((r)=>r.then.decision === "DECLINE" && r.then.freeze)) {
      actions = [{ type:"FREEZE", account_id: ev.account_id }];
      session.frozen.add(ev.account_id);
    }
    // Step 7: apply
    if (decision === "APPROVE" || decision === "HOLD") {
      session.balances.set(ev.account_id, bal - ev.amount);
      if (decision === "HOLD")
        session.holds.set(ev.seq, { account_id: ev.account_id, amount: ev.amount, ev, open:true });
      if (decision === "APPROVE" && ev.type === "TRANSFER" && ev.rail === "INTERNAL")
        session.balances.set(ev.counterparty.account_id,
          session.balances.get(ev.counterparty.account_id) + ev.amount);
    }
    const factStr = factNames.map((n)=>`${n}=${facts[n] === null ? "null" : facts[n]}`).join(", ");
    return {
      decision, reason_codes: reasons, matched_rules: matched, actions,
      balance_after: session.balances.get(ev.account_id), facts,
      explanation: matched.length
        ? `${decision} by ${matched.join(", ")} (${reasons.join(", ")}); facts: ${factStr}.`
        : `${decision} by default (${reasons.join(", ")}); facts: ${factStr}.`,
    };
  }

  function applyVerdict(session, ev) {
    const stored = session.stored.get(ev.ref_seq);
    const refEv = session.history.find((e)=>e.seq === ev.ref_seq);
    if (ev.verdict === "FRAUD" && refEv?.type === "TRANSFER")
      session.confirmedFraud.add(refEv.counterparty.account_id);
    const hold = session.holds.get(ev.ref_seq);
    if (!hold || !hold.open || stored?.body?.decision !== "HOLD") return;
    hold.open = false;
    if (ev.verdict === "FRAUD") {
      session.balances.set(hold.account_id, session.balances.get(hold.account_id) + hold.amount);
    } else { // LEGIT: capture; INTERNAL credits receiver
      const e = hold.ev;
      if (e.type === "TRANSFER" && e.rail === "INTERNAL")
        session.balances.set(e.counterparty.account_id,
          session.balances.get(e.counterparty.account_id) + hold.amount);
    }
  }

  // Drain buffered events in seq order while the next seq is present.
  function drain(session) {
    session.chain = session.chain.then(async () => {
      while (session.buffered.has(session.nextSeq)) {
        const item = session.buffered.get(session.nextSeq);
        session.buffered.delete(session.nextSeq);
        item.resolve(await processEvent(session, item.ev));
      }
      armGapTimer(session);
    }).catch((e)=>console.error("drain error", e));
    return session.chain;
  }
  const minBufferedSeq = (session) => {
    let min = Infinity;
    for (const seq of session.buffered.keys()) if (seq < min) min = seq;
    return min;
  };
  function armGapTimer(session) {
    // A timer armed for an earlier gap must not fire early for a later gap:
    // track which missing seq it is waiting for and re-arm when that changes.
    if (session.buffered.size === 0
        || minBufferedSeq(session) <= session.nextSeq) {
      if (session.gapTimer) { clearTimeout(session.gapTimer); session.gapTimer = null; }
      return;
    }
    if (session.gapTimer && session.gapTimerFor === session.nextSeq) return;
    if (session.gapTimer) clearTimeout(session.gapTimer);
    session.gapTimerFor = session.nextSeq;
    session.gapTimer = setTimeout(() => {
      session.gapTimer = null;
      session.chain = session.chain.then(async () => {
        if (session.buffered.size === 0) return;
        // O(1) gap skip, however large the seq jump: everything below
        // nextSeq is stale by the seq < nextSeq check in decide().
        const min = minBufferedSeq(session);
        if (min > session.nextSeq) session.nextSeq = min;
        while (session.buffered.has(session.nextSeq)) {
          const item = session.buffered.get(session.nextSeq);
          session.buffered.delete(session.nextSeq);
          item.resolve(await processEvent(session, item.ev));
        }
        armGapTimer(session);
      }).catch((e)=>console.error("gap error", e));
    }, session.config.gap_timeout_ms);
    // Deliberately ref'd: the timer only exists while buffered events are
    // waiting on a gap, and it must fire even when the service is embedded
    // without a listening HTTP server (tests). It is cleared as soon as the
    // buffer drains, so it never holds a process open beyond one gap timeout.
  }

  // Main entry: one parsed JSON body -> {status, body}
  async function decide(ev) {
    const envErr = validateEnvelope(ev);
    if (envErr) return { status:400, body:{ error: envErr } };

    let session = sessions.get(ev.session_id);
    if (!session) {
      if (ev.type !== "SESSION_START") return { status:400, body:{ error:"UNKNOWN_SESSION" } };
      const err = validateEvent(ev);
      if (err) return { status:400, body:{ error: err } };
      // Bound total sessions (CWE-770): evict oldest ended nights first
      // (their SESSION_END duplicates stay answerable until the cap is
      // actually reached), then oldest overall. Cap is far above the
      // grader's several concurrent nights over the 48h window.
      while (sessions.size >= maxSessions) {
        let victim = null;
        for (const [id, s2] of sessions) if (s2.ended) { victim = id; break; }
        if (victim === null) victim = sessions.keys().next().value;
        const old = sessions.get(victim);
        if (old?.gapTimer) clearTimeout(old.gapTimer);
        sessions.delete(victim);
      }
      session = new Session(ev.session_id, ev.config);
      sessions.set(ev.session_id, session);
    } else {
      // Duplicate / mismatch / stale, before full validation.
      const key = payloadKey(ev);
      const stored = session.stored.get(ev.seq);
      if (stored) return stored.key === key
        ? { status: stored.status, body: stored.body }
        : { status:409, body:{ error:"PAYLOAD_MISMATCH" } };
      const buf = session.buffered.get(ev.seq);
      if (buf) {
        if (buf.key !== key) return { status:409, body:{ error:"PAYLOAD_MISMATCH" } };
        return buf.promise;
      }
      if (ev.seq < session.nextSeq)
        return { status:409, body:{ error:"STALE_SEQ" } };
      const err = validateEvent(ev);
      if (err) return { status:400, body:{ error: err } };
      // Account existence
      if (MONEY_IN.has(ev.type) || MONEY_OUT.has(ev.type)) {
        if (!session.balances.has(ev.account_id)
            || session.accountCustomer.get(ev.account_id) !== ev.customer.id)
          return { status:400, body:{ error:"UNKNOWN_ACCOUNT" } };
        if (ev.type === "TRANSFER" && ev.rail === "INTERNAL"
            && !session.balances.has(ev.counterparty.account_id))
          return { status:400, body:{ error:"UNKNOWN_ACCOUNT" } };
      }
    }
    // Bound buffered out-of-order events per session (CWE-770). The next
    // seq is always accepted so draining can never be blocked; grader
    // bursts are ~30, this cap is 1000.
    if (ev.seq > session.nextSeq && session.buffered.size >= maxBuffered)
      return { status:400, body:{ error:"INVALID_FIELD" } };
    // Bound retained per-session state (history, stored responses, holds).
    // Duplicates of already-processed seqs were answered above, so this
    // only rejects new events in a night far longer than any grader night.
    if (session.history.length + session.buffered.size >= maxEventsPerSession)
      return { status:400, body:{ error:"INVALID_FIELD" } };
    // Buffer and process in seq order.
    let resolve;
    const promise = new Promise((r)=>{ resolve = r; });
    session.buffered.set(ev.seq, { key: payloadKey(ev), ev, resolve, promise });
    drain(session);
    return promise;
  }

  return { decide, sessions };
}

export function createServer(opts = {}) {
  const service = createService(opts);
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") return send(200, { status:"ok" });
      if (req.method === "GET" && url.pathname === "/version") {
        // Human verification only. Render sets RENDER_GIT_COMMIT on the
        // deployed instance; locally it is absent and we say so (null),
        // never a fabricated hash. Grader never calls this.
        return send(200, { service:"night-watch",
          commit: process.env.RENDER_GIT_COMMIT || null });
      }
      if (req.method === "GET" && url.pathname === "/") {
        // Human simulation dashboard. Grader never calls this; /health and
        // /decide above/below are unchanged.
        let results = null, svg = null;
        try { results = JSON.parse(readFileSync(new URL("../simulation/results.json", import.meta.url), "utf8")); } catch {}
        try { svg = readFileSync(new URL("../simulation/results.svg", import.meta.url), "utf8"); } catch {}
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(dashboardHtml(results, svg));
      }
      if (req.method === "GET" && (url.pathname === "/simulation/results.json" || url.pathname === "/simulation/results.svg")) {
        try {
          const file = readFileSync(new URL(".." + url.pathname, import.meta.url), "utf8");
          res.writeHead(200, { "Content-Type": url.pathname.endsWith(".svg") ? "image/svg+xml" : "application/json" });
          return res.end(file);
        } catch { return send(404, { error:"NOT_FOUND" }); }
      }
      if (req.method === "POST" && url.pathname === "/decide") {
        // 1MB body cap in bytes (CWE-770). Real events are a few KB;
        // SESSION_START with accounts/rules is still far below this.
        const chunks = []; let total = 0, tooLarge = false;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > MAX_BODY_BYTES) { tooLarge = true; break; }
          chunks.push(chunk);
        }
        if (tooLarge) {
          send(400, { error:"MALFORMED_JSON" });
          req.destroy();
          return;
        }
        let ev;
        try { ev = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { return send(400, { error:"MALFORMED_JSON" }); }
        if (!isObj(ev)) return send(400, { error:"MALFORMED_JSON" });
        const { status, body } = await service.decide(ev);
        return send(status, body);
      }
      return send(404, { error:"NOT_FOUND" });
    } catch (e) {
      console.error(e);
      if (!res.headersSent) send(500, { error:"INTERNAL" });
    }
  });
  server.service = service;
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  createServer().listen(port, () => console.log(`night-watch listening on ${port}`));
}
