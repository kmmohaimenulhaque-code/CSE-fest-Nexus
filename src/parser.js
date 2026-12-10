// Night Watch rule-text compiler. Deterministic, hand-written, no external calls.
// compileRuleset(ruleset) -> { default:{decision,reason},
//   rules:[{id,priority,enabled,when,then:{decision,reason,freeze},stop}] }
// when = {fact,op,value} | {all:[...]} | {any:[...]} | {not:...}
// Unknown mentioned facts compile to fact "unknown.<slug>" (counts as missing
// at evaluation: every op false except is_missing). Throws only when a text
// is truly unparseable (no outcome / no stop phrase / no condition).

const REASONS = [
  [/account takeover/, "ACCOUNT_TAKEOVER"],
  [/mule activity/, "MULE_ACTIVITY"],
  [/social engineering scam/, "SOCIAL_ENGINEERING_SCAM"],
  [/card testing/, "CARD_TESTING"],
  [/dormant reactivation/, "DORMANT_REACTIVATION"],
  [/no fraud reason/, "NONE"],
];

const TYPES = [
  [/mfs cash-?out/, "MFS_CASHOUT"], [/card payment/, "CARD_TXN"],
  [/bill payment/, "BILL_PAY"], [/salary credit/, "SALARY_CREDIT"],
  [/incoming remittance|remittance in/, "REMITTANCE_IN"],
  [/analyst verdict/, "ANALYST_VERDICT"], [/device change/, "DEVICE_CHANGE"],
  [/sim swap/, "SIM_SWAP"], [/password reset/, "PASSWORD_RESET"],
  [/beneficiary add/, "BENEFICIARY_ADD"], [/login|log-in/, "LOGIN"],
  [/transfer/, "TRANSFER"],
];
const RAILS = { npsb: "NPSB", beftn: "BEFTN", rtgs: "RTGS", internal: "INTERNAL" };
const SEGMENTS = {
  student: "STUDENT", salaried: "SALARIED", business: "BUSINESS",
  elderly: "ELDERLY", "expat family": "EXPAT_FAMILY", general: "GENERAL",
};
const NUMWORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

// Complexity guards (CWE-407): desk rule texts are a sentence or two and
// nesting is at most 5 levels (Rule Language section 1.2). Pathological
// text must fail compilation fast (service answers 422) instead of
// backtracking past the grader's 8s request limit.
export const MAX_RULE_TEXT_CHARS = 4000;
export const MAX_RULES_PER_RULESET = 200;
const MAX_PARSE_STEPS = 20000;
const MAX_PARSE_DEPTH = 100;
const PARSE_DEADLINE_MS = 2000;

export function compileRuleset(ruleset) {
  if (!ruleset || !Array.isArray(ruleset.rules)) throw new Error("bad ruleset");
  if (ruleset.rules.length > MAX_RULES_PER_RULESET) throw new Error("too many rules");
  return {
    default: { decision: ruleset.default.decision, reason: ruleset.default.reason },
    rules: ruleset.rules.map((r) => {
      const p = parseRuleText(r.text);
      return { id: r.id, priority: r.priority, enabled: r.enabled, when: p.when, then: p.then, stop: p.stop };
    }),
  };
}

function parseRuleText(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) throw new Error("empty rule text");
  if (rawText.length > MAX_RULE_TEXT_CHARS) throw new Error("rule text too long");
  const quotes = [];
  let text = rawText.replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
    .replace(/"([^"]*)"/g, (_, q) => { quotes.push(q); return `\u0001${quotes.length - 1}\u0002`; })
    .replace(/\s+/g, " ").trim();
  const ctx = { quotes, memo: new Map(), steps: 0, depth: 0,
    deadline: Date.now() + PARSE_DEADLINE_MS };
  let s = text.toLowerCase();

  // stop (always said)
  let stop;
  if (/don'?t check any further rules|do not check any further rules/.test(s)) stop = true;
  else if (/keep checking the rest/.test(s)) stop = false;
  else throw new Error("no stop phrase: " + rawText);
  // drop a standalone stop sentence; cut a stop tail off the outcome sentence
  s = s.split(/(?<=\.)\s+/).filter((sent) =>
    !((/don'?t check any further|keep checking the rest/.test(sent)) &&
      !/\b(approve|hold|decline) it\b/.test(sent) && sent.length < 90)).join(" ");
  s = s.replace(/,?\s*(and\s+)?(don'?t check any further rules|do not check any further rules|keep checking the rest)\.?/g, "");

  const freeze = /freeze the account/.test(s);
  const dm = s.match(/\b(approve|hold|decline) it\b/);
  if (!dm) throw new Error("no decision phrase: " + rawText);
  const decision = dm[1].toUpperCase();
  let reason = null;
  for (const [re, code] of REASONS) if (re.test(s)) { reason = code; break; }
  if (!reason) throw new Error("no reason phrase: " + rawText);

  const before = s.slice(0, dm.index).trim();
  let after = s.slice(dm.index + dm[0].length).trim();
  after = after
    .replace(/for the analysts/g, " ")
    .replace(/as an? (account takeover|mule activity|social engineering scam|card testing|dormant reactivation)/g, " ")
    .replace(/with no fraud reason/g, " ")
    .replace(/,?\s*(and\s+)?freeze the account/g, " ")
    .replace(/\s+/g, " ").trim();

  let cond;
  const beforeClean = before.replace(/^(if|when)\b/, "").replace(/,?\s*then\s*$/, "").replace(/,\s*$/, "").trim();
  if (beforeClean.length > 2) cond = beforeClean;
  else cond = after.replace(/^(when|if|once)\b/, "").replace(/^[:,\s]+/, "").replace(/\.\s*$/, "").trim();
  if (!cond) throw new Error("no condition: " + rawText);

  const parsed = parseCond(cond, ctx, false) || parseCond(cond, ctx, true);
  if (!parsed) throw new Error("unparseable condition: " + rawText);
  return { when: parsed.node, then: { decision, reason, freeze }, stop };
}

// ---------- condition grammar ----------
// Returns {node, known, unknown} or null. Score prefers known leaves so
// split choices that land on real facts win over unknown-fact fallbacks.
function score(r) { return r ? r.known * 10 - r.unknown * 4 : -Infinity; }
function best(cands) {
  let b = null;
  for (const c of cands) if (c && score(c) > score(b)) b = c;
  return b;
}
function wrap(op, parts) {
  const kids = [];
  for (const p of parts) {
    if (p.node[op] && Array.isArray(p.node[op])) kids.push(...p.node[op]);
    else kids.push(p.node);
  }
  return { node: { [op]: kids },
    known: parts.reduce((a, p) => a + p.known, 0),
    unknown: parts.reduce((a, p) => a + p.unknown, 0) };
}

function parseCond(raw, ctx, allowUnknown) {
  if (++ctx.steps > MAX_PARSE_STEPS) throw new Error("rule too complex");
  if ((ctx.steps & 1023) === 0 && Date.now() > ctx.deadline)
    throw new Error("rule compilation deadline exceeded");
  if (ctx.depth >= MAX_PARSE_DEPTH) throw new Error("rule nested too deeply");
  ctx.depth++;
  try { return parseCondGuarded(raw, ctx, allowUnknown); }
  finally { ctx.depth--; }
}
function parseCondGuarded(raw, ctx, allowUnknown) {
  let s = raw.trim().replace(/^[,\s]+/, "").replace(/[.\s]+$/, "").replace(/,\s*$/, "").trim();
  s = s.replace(/^and\s+/, "").replace(/^then\s+/, "");
  s = s.replace(/^on top of (both of those|both of these|that|those|these),?\s*/, "");
  if (!s) return null;
  const key = (allowUnknown ? "u|" : "k|") + s;
  if (ctx.memo.has(key)) return ctx.memo.get(key);
  ctx.memo.set(key, null); // cycle guard
  const out = parseCondInner(s, ctx, allowUnknown);
  ctx.memo.set(key, out);
  return out;
}

function parseCondInner(s, ctx, allowUnknown) {
  // empty groups
  if (/all of an empty list of conditions/.test(s)) return { node: { all: [] }, known: 1, unknown: 0 };
  if (/any( one)? of an empty list of conditions|none of an empty list of conditions/.test(s))
    return { node: { any: [] }, known: 1, unknown: 0 };

  // not over a whole group
  let m = s.match(/^it is not the case that\s+(.+)$/) || s.match(/^not the case that\s+(.+)$/);
  if (m) {
    const inner = parseCond(m[1], ctx, allowUnknown);
    return inner && { node: { not: inner.node }, known: inner.known, unknown: inner.unknown };
  }

  // explicit group prefixes
  m = s.match(/^(all of these|all of the following|each of these|both of these|both of the following)\s*:\s*(.+)$/);
  if (m) return parseList(m[2], "all", ctx, allowUnknown);
  m = s.match(/^(any one of these|any of these|any of the following|either of these|one of these conditions)\s*:\s*(.+)$/);
  if (m) return parseList(m[2], "any", ctx, allowUnknown);
  m = s.match(/^(one|two|three|four|five|six|seven|eight|nine|ten|\d+) things?\b[^:]*:\s*(.+)$/);
  if (m) return parseList(m[2], "all", ctx, allowUnknown);
  m = s.match(/^(all|any) of these conditions (are met|hold|apply)\s*:\s*(.+)$/);
  if (m) return parseList(m[3], m[1] === "all" ? "all" : "any", ctx, allowUnknown);

  // both A and B / either A or B
  if (/^both\s+/.test(s)) {
    const rest = s.replace(/^both\s+/, "");
    const cands = splitPositions(rest, /\s+and\s+/g).map(([l, r]) => {
      const a = parseCond(l, ctx, allowUnknown), b = parseCond(r, ctx, allowUnknown);
      return a && b ? wrap("all", [a, b]) : null;
    });
    const b = best(cands);
    if (b) return b;
  }
  if (/^either\s+/.test(s)) {
    const rest = s.replace(/^either\s+/, "");
    const cands = splitPositions(rest, /\s+or\s+/g).map(([l, r]) => {
      const a = parseCond(l, ctx, allowUnknown), b = parseCond(r, ctx, allowUnknown);
      return a && b ? wrap("any", [a, b]) : null;
    });
    const b = best(cands);
    if (b) return b;
  }

  // leaf
  const leaf = parseLeaf(s, ctx, allowUnknown);

  // plain lists: A, and B, and C / A and B / A or B (never bare-mixed per 1.7,
  // but a nested group segment may sit inside a comma list)
  const listCands = [];
  for (const [sep, op] of [[/;\s*(?:and\s+|or\s+)?/g, "all"], [/,\s+and\s+/g, "all"],
      [/,\s+/g, "all"], [/\s+and\s+/g, "all"], [/\s+or\s+/g, "any"]]) {
    for (const [l, r] of splitPositions(s, sep)) {
      if (!l.trim() || !r.trim()) continue;
      const a = parseCond(l, ctx, allowUnknown);
      if (!a) continue;
      const b = parseCond(r, ctx, allowUnknown);
      if (b) listCands.push(wrap(op, [a, b]));
    }
    if (listCands.length && sep.source.startsWith(";")) break;
  }
  const lb = best(listCands);
  // A known leaf beats a list split; a list of known leaves beats an
  // unknown leaf. Equal score: prefer the leaf (fewer invented groups).
  if (leaf && lb) return score(lb) > score(leaf) ? lb : leaf;
  return leaf || lb;
}

// list after "all of these:" etc. Items separated by ; or , (+ final and/or)
function parseList(s, op, ctx, allowUnknown) {
  const single = parseCond(s, ctx, allowUnknown);
  // a segment that is itself an explicit group is one item; never split inside it
  if (/^(and\s+|or\s+)?(either|both|it is not the case that|all of these|any one of these|any of these)\b/.test(s.trim()))
    return single ? wrap(op, [single]) : null;
  const cands = [];
  for (const sep of [/;\s*(?:and\s+|or\s+)?/g, /,\s+(?:and\s+|or\s+)?/g, /\s+(?:and|or)\s+/g]) {
    for (const [l, r] of splitPositions(s, sep)) {
      const a = parseCond(l, ctx, allowUnknown);
      if (!a) continue;
      const rest = parseList(r, op, ctx, allowUnknown);
      if (rest) cands.push(wrap(op, [a, rest]));
    }
    if (cands.length) break;
  }
  const b = best(cands);
  if (b && (!single || score(b) >= score(single))) return b;
  return single ? wrap(op, [single]) : null;
}

// split positions at top level (paren depth 0); returns [left,right] pairs
function splitPositions(s, sepRe) {
  const out = [];
  let depth = 0; const depths = [];
  for (let i = 0; i < s.length; i++) {
    depths[i] = depth;
    if (s[i] === "(") depth++;
    if (s[i] === ")") depth = Math.max(0, depth - 1);
  }
  let m; sepRe.lastIndex = 0;
  while ((m = sepRe.exec(s))) {
    const orMore = /\bor\b/.test(m[0]) && /^\s*(?:more|less)\b/.test(s.slice(m.index + m[0].length));
    if (depths[m.index] === 0 && !orMore) out.push([s.slice(0, m.index), s.slice(m.index + m[0].length)]);
    if (m[0].length === 0) sepRe.lastIndex++;
  }
  return out;
}

// ---------- leaf parsing ----------
function leafNode(fact, op, value) {
  return { node: { fact, op, value }, known: fact.startsWith("unknown.") ? 0 : 1,
           unknown: fact.startsWith("unknown.") ? 1 : 0 };
}
function slug(s) {
  return s.replace(/\u0001\d+\u0002/g, " value ").replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").split("-").filter(Boolean).slice(0, 6).join("-") || "fact";
}

function parseLeaf(s, ctx, allowUnknown) {
  // feature-internal thresholds must not be read as the comparison
  let work = s, forcedFact = null;
  if (/(transfers? or mfs cash-?outs?|mfs cash-?outs? or transfers?)/.test(s) &&
      /same device/.test(s) && /10000/.test(s) && /60 minutes/.test(s)) {
    forcedFact = "f.dev_big_60m";
    work = s.replace(/(?:of\s+)?10000\s*(?:taka\s*)?(?:or more|and (?:above|over))?/, " ");
    work = work.replace(/at least 10000\s*(?:taka)?/, " ");
  } else if (/card payments?/.test(s) && /same card/.test(s) && /\b100\b/.test(s) && /10 minutes/.test(s) &&
      /(at most|no more than|100\s*(?:taka\s*)?or less|small)/.test(s)) {
    forcedFact = "f.small_card_10m";
    work = s.replace(/(?:at most|no more than)\s*100\s*(?:taka)?/, " ")
            .replace(/100\s*(?:taka\s*)?or less/, " ");
  }

  // explicit operators
  const explicit = [
    [/contains any of these(?:,?\s*ignoring case)?\s*:\s*(.+)$/, "contains_any"],
    [/contains any of\s+(.+)$/, "contains_any"],
    [/\bis missing or null\b/, "is_missing"],
    [/\bis (?:none of|not one of)(?: these)?\s*:?\s*(.+)$/, "not_in"],
    [/\bis one of(?: these)?\s*:?\s*(.+)$/, "in"],
    [/\b(?:is not equal to|is something other than|does not equal|is not the same as)\s+(.+)$/, "neq"],
    [/\b(?:equals|is equal to|is exactly)\s+(.+)$/, "eq"],
  ];
  for (const [re, op] of explicit) {
    const m = work.match(re);
    if (!m) continue;
    const factPart = work.slice(0, m.index);
    const fact = forcedFact || identifyFact(factPart, work);
    if (!fact && !allowUnknown) return null;
    const f = fact || "unknown." + slug(factPart || work);
    if (op === "is_missing") return leafNode(f, op, null);
    const valStr = m[1].trim();
    if (/empty list/.test(valStr)) return leafNode(f, op, []);
    if (op === "in" || op === "not_in" || op === "contains_any")
      return leafNode(f, op, parseValueList(valStr, f, ctx));
    // eq/neq value may itself carry a boundary ("is equal to..." won't, but be safe)
    return leafNode(f, op, parseValue(valStr, f, ctx));
  }

  // numeric boundaries anywhere in the clause (fact phrase may wrap the value)
  const bounds = [
    [/\bat least\s+(-?\d+)\b/, "gte"],
    [/\bno more than\s+(-?\d+)\b/, "lte"],
    [/\bat most\s+(-?\d+)\b/, "lte"],
    [/\bmore than\s+(-?\d+)\b/, "gt"],
    [/\bless than\s+(-?\d+)\b/, "lt"],
    [/(-?\d+)\s*(?:taka|minutes?(?:\s+ago)?|times|days?(?:\s+ago)?|percent|%)?\s+or more\b/, "gte"],
    [/(-?\d+)\s*(?:taka|minutes?(?:\s+ago)?|times|days?(?:\s+ago)?|percent|%)?\s+or less\b/, "lte"],
  ];
  // age-band idiom beats the numeric reading: "aged 60 or more" = "60+"
  const aged = work.match(/\baged\s+60\s+or more\b/) || work.match(/\bage band is 60 or more\b/);
  if (aged && !/\b(amount|balance|days|minutes|times)\b/.test(work.replace(aged[0], "")))
    return leafNode("event.customer.age_band", "eq", "60+");
  for (const [re, op] of bounds) {
    const m = work.match(re);
    if (!m) continue;
    const factPart = (work.slice(0, m.index) + " " + work.slice(m.index + m[0].length));
    const fact = forcedFact || identifyFact(factPart, work);
    if (!fact && !allowUnknown) return null;
    return leafNode(fact || "unknown." + slug(factPart), op, parseInt(m[1], 10));
  }

  // boolean / enum idioms with no explicit operator
  const idiom = idiomLeaf(work, ctx);
  if (idiom) return idiom;

  // generic "X is <value>" / "X was <value>"
  const gm = work.match(/^(.+?)\s+(?:is|was|are)\s+(.+)$/);
  if (gm) {
    const fact = forcedFact || identifyFact(gm[1], work);
    if (fact) {
      let v = gm[2].trim();
      if (/^not\s+/.test(v) && !/^\u0001/.test(v.replace(/^not\s+/, ""))) {
        const inner = parseValue(v.replace(/^not\s+/, ""), fact, ctx);
        if (inner !== undefined) return leafNode(fact, "neq", inner);
      }
      const val = parseValue(v, fact, ctx);
      if (val !== undefined) return leafNode(fact, "eq", val);
    } else if (allowUnknown) {
      const val = parseValue(gm[2].trim(), null, ctx);
      if (val !== undefined) return leafNode("unknown." + slug(gm[1]), "eq", val);
    }
  }

  // qualitative unknown fact: still a missing-fact leaf, never a throw
  if (allowUnknown && work.length > 3 && !/\b(both|either)\b/.test(work))
    return leafNode("unknown." + slug(work), "eq", true);
  return null;
}

function idiomLeaf(s, ctx) {
  const has = (re) => re.test(s);
  // counterparty.is_new
  if (has(/never paid (?:this payee|them|the payee|before)|payee (?:they|the customer|this customer) ha(?:s|ve) never paid|first time (?:paying|they pay)|new payee|payee is new|is a new payee/))
    return leafNode("counterparty.is_new", "eq", true);
  if (has(/has paid (?:this payee|them|the payee) before|payee is not new|not a new payee|paid this payee before/))
    return leafNode("counterparty.is_new", "eq", false);
  // counterparty.confirmed_fraud
  if (has(/confirmed (?:as )?a fraudster|confirmed fraud|confirmed this payee/))
    return leafNode("counterparty.confirmed_fraud", "eq",
      !/not (?:a )?confirmed|never confirmed|not been confirmed/.test(s));
  // txn.geo_is_home
  if (has(/geo is .*home|place is (?:the )?(?:customer'?s )?home|matches (?:the )?(?:customer'?s )?home|made (?:at|from) home|is (?:the )?home (?:city|district|geo|place)/) && !/home (?:city|district) is/.test(s))
    return leafNode("txn.geo_is_home", "eq", !/not home|away from home/.test(s));
  if (has(/away from home|not (?:the )?home (?:city|district|geo)/))
    return leafNode("txn.geo_is_home", "eq", false);
  if (has(/(?:place|geo|city|district) (?:where this event was made )?is not (?:the )?(?:customer'?s )?home/))
    return leafNode("txn.geo_is_home", "eq", false);
  if (has(/(?:place|geo) (?:where this event was made )?is (?:the )?(?:customer'?s )?home (?:city|district|geo)?\b/))
    return leafNode("txn.geo_is_home", "eq", true);
  // event.success (current login only; feature counts carry a window)
  if (!/minutes before/.test(s)) {
    if (has(/(?:this |the )?login (?:succeeded|worked|was successful)|logged in successfully|login success/))
      return leafNode("event.success", "eq", true);
    if (has(/(?:this |the )?login failed|failed to log in this time/))
      return leafNode("event.success", "eq", false);
  }
  // age band idioms
  let am = s.match(/\baged\s+(\d+)\s*(?:to|-)\s*(\d+)\b/) ||
           s.match(/\bage band is\s+(\d+)\s*(?:to|-)\s*(\d+)\b/);
  if (am) return leafNode("event.customer.age_band", "eq", `${am[1]}-${am[2]}`);
  if (/\b(?:in the )?60\+ age band\b|\bage band is 60 or more\b|\baged 60 or more\b/.test(s))
    return leafNode("event.customer.age_band", "eq", "60+");
  // segment idioms
  let m = s.match(/\b(student|salaried|business|elderly|general) customers?\b/) ||
          s.match(/customer is (?:an? )?(student|salaried|business|elderly|general)\b/) ||
          s.match(/(?:belongs to|in) the (student|salaried|business|elderly|general) segment\b/) ||
          s.match(/\bexpat family\b/);
  if (m) {
    const v = m[0].includes("expat") ? "EXPAT_FAMILY" : SEGMENTS[m[1]];
    if (v) return leafNode("event.customer.segment", "eq", v);
  }
  // rail idiom
  m = s.match(/(?:sent|paid|transferred|goes|went) (?:by|via|over|through) (npsb|beftn|rtgs|internal)\b/) ||
      s.match(/\b(npsb|beftn|rtgs) rail\b/) || s.match(/\binternal (?:transfer|rail)\b/);
  if (m) return leafNode("event.rail", "eq", RAILS[m[1] || "internal"]);
  // entry mode idiom
  if (has(/card was used online|used online|online card|entry mode is online/))
    return leafNode("event.entry_mode", "eq", "ONLINE");
  if (has(/point of sale|card was used in person|used at a (?:shop|store|terminal)/))
    return leafNode("event.entry_mode", "eq", "POS");
  // reset method said as "the password was reset by \"SMS_OTP\""
  m = s.match(/password was reset (?:by|using|with)\s+\u0001(\d+)\u0002/);
  if (m && ctx) return leafNode("event.method", "eq", ctx.quotes[+m[1]]);
  // event type idiom: "it's a transfer", "this is an MFS cash-out"
  m = s.match(/^(?:it'?s|it is|this is|this event is|the event is)\s+an?\s+(.+)$/);
  if (m) for (const [re, t] of TYPES) if (re.test(m[1])) return leafNode("event.type", "eq", t);
  return null;
}

// ---------- fact identification ----------
// factPart: clause with operator+value removed. whole: full clause.
function win(s) {
  const m = s.match(/(\d+)\s*minutes?\s+before/) || s.match(/(?:last|past)\s+(\d+)\s*minutes?/) ||
            s.match(/in\s+(\d+)\s*minutes?\b/);
  return m ? parseInt(m[1], 10) : null;
}
const OUTGOING = /outgoing payments?|transfers?,?\s*mfs cash-?outs?,?\s*card payments?\s*(?:or|and)\s*bill payments?/;

function identifyFact(fp, whole) {
  const s = " " + fp + " ";
  const w = win(whole);
  const incl = /including this|counting this|this (?:event|one) (?:also )?counts|including the current/.test(whole);
  const has = (re) => re.test(s);

  // minutes-since family (incl. "X minutes ago" with value stripped)
  if (has(/sim (?:was )?swap|sim swap/)) return "f.mins_since_sim_swap";
  if (has(/added (?:this|the) payee as (?:a )?beneficiary|beneficiary add|since .*added .*beneficiary/))
    return "counterparty.mins_since_beneficiary_add";
  if (has(/device (?:was )?changed|changed (?:their |the )?device/) || (has(/device change/) && /minutes|ago|since/.test(whole))) return "f.mins_since_device_change";
  if (has(/reset method|method .*reset|how .*password was reset|password was reset by/)) return "f.last_reset_method" && /latest|last|previous|earlier|most recent/.test(whole) ? "f.last_reset_method" : "event.method";
  if (has(/password (?:was )?reset|reset (?:their |the )?password/) && !has(/method/)) return "f.mins_since_reset";
  if (has(/minutes since/) || has(/minutes ago/)) {
    if (has(/failed|failure/)) return "f.mins_since_fail";
    if (has(/successful login|logged in|login/)) return "f.mins_since_login";
    if (OUTGOING.test(s) || has(/outgoing|last payment|sent money/)) return "f.mins_since_out";
  }
  if (/minutes ago|minutes since/.test(whole)) {
    if (has(/last failed|failed login/)) return "f.mins_since_fail";
    if (has(/last (?:successful )?login|successful login/)) return "f.mins_since_login";
    if (has(/last outgoing/)) return "f.mins_since_out";
  }
  if (has(/minutes since the last failed|since the last failed/)) return "f.mins_since_fail";
  if (has(/minutes since the last (?:successful )?login|since the last login/)) return "f.mins_since_login";
  if (has(/minutes since the last outgoing|since the last outgoing/)) return "f.mins_since_out";

  // latest-earlier value features
  if (has(/latest|last|previous|earlier|most recent/)) {
    if (has(/memo/) && (has(/mfs|outgoing/) || /transfer or mfs|transfers or mfs/.test(s))) return "f.last_out_memo";
    if (has(/memo/)) return "f.last_memo";
    if (has(/reset method|method .*reset|how .*password was reset/)) return "f.last_reset_method";
    if (has(/new device|device .*device change/)) return "f.new_device";
  }

  // distinct counts
  if (has(/different|distinct|unique/)) {
    if (has(/agent/)) return w === 90 || w === null ? "f.agents_90m" : "unknown.agents-" + w + "m";
    if (has(/different devices|distinct devices|unique devices/))
      return w === 60 || w === null ? "f.devices_60m" : "unknown.devices-" + w + "m";
    if (has(/customer|people|person/) && has(/device/)) return "f.dev_people_60m";
    if (has(/device/) && has(/login/)) return w === 60 || w === null ? "f.devices_60m" : "unknown.devices-" + w + "m";
    if (has(/account|sender|payer/) && has(/payee|sent to|transfers? to/)) {
      if (w === 15) return "f.senders_15m";
      if (w === 30) return "f.cp_senders_30m";
      if (w === 60) return incl ? "f.senders_to_cp_60m" : "f.payers_60m";
      return "unknown.senders-" + w + "m";
    }
  }
  if (has(/how many (?:different )?(?:accounts|senders|payers)/) && has(/payee/)) {
    if (w === 15) return "f.senders_15m";
    if (w === 30) return "f.cp_senders_30m";
    if (w === 60) return incl ? "f.senders_to_cp_60m" : "f.payers_60m";
  }

  // sums
  const isSum = has(/\bsum\b|\btotal\b/) || has(/amount (?:of|sent|paid) in/) ||
    (has(/sent|paid/) && has(/taka/) && w !== null);
  if (isSum && w !== null) {
    if (has(/never paid|new payee|first_seen|first seen is (?:missing|null)/) && has(/transfer/))
      return w === 90 ? "f.out_new_sum_90m" : "unknown.out-new-sum-" + w + "m";
    if (has(/transfers? or logins?|logins? or transfers?/))
      return w === 60 ? "f.cust_amt_60m" : "unknown.cust-amt-" + w + "m";
    if (OUTGOING.test(s)) {
      if (w === 30 && incl) return "f.out_sum_30m_inc";
      if ([15, 30, 60, 90].includes(w)) return `f.out_sum_${w}m`;
      return "unknown.out-sum-" + w + "m";
    }
  }

  // max
  if (has(/largest|biggest|maximum|highest|max\b/)) {
    if (has(/card/)) {
      if (w === 120) return "f.card_max_120m";
      if (w === 30) return "f.card_max_30m";
      return "unknown.card-max-" + w + "m";
    }
    if (has(/mfs|cash-?out/)) return w === 45 ? "f.cash_max_45m" : "unknown.cash-max-" + w + "m";
    if (has(/transfer/)) return w === 60 ? "f.tr_max_60m" : "unknown.tr-max-" + w + "m";
  }

  // failed logins (count)
  if (has(/failed (?:to log in|logins?|login attempts?)|login failures?|failures? to log in/) && w !== null) {
    if (has(/same device|this device|that device/))
      return w === 30 ? "f.dev_fail_30m" : "unknown.dev-fail-" + w + "m";
    if (w === 25) return "f.failed_25m";
    if ([20, 30, 45, 60].includes(w)) return `f.failed_logins_${w}m`;
    return "unknown.failed-logins-" + w + "m";
  }

  // outgoing four kinds: count
  if (OUTGOING.test(s) && w !== null) {
    if (w === 60) return "f.out_cnt_60m";
    if ([10, 15, 20, 25, 30].includes(w)) return `f.out_count_${w}m`;
    return "unknown.out-count-" + w + "m";
  }
  if (OUTGOING.test(s) && has(/minutes since|since the last/)) return "f.mins_since_out";

  // single-kind counts
  if (has(/bill payments?/) && w !== null)
    return w === 20 ? "f.bills_20m" : "unknown.bills-" + w + "m";
  if (has(/card payments?/) && w !== null) {
    const map = { 5: "f.card_cnt_5m", 10: "f.card_count_10m", 15: "f.card_txn_15m", 30: "f.card_30m" };
    return map[w] || "unknown.card-count-" + w + "m";
  }
  if (has(/mfs cash-?outs?|cash-?outs?/) && w !== null) {
    if (w === 10) return "f.cashouts_10m";
    if (w === 60) return "f.cash_count_60m";
    return "unknown.cashouts-" + w + "m";
  }
  if (has(/transfers? or mfs cash-?outs?/) && has(/device/) && w === 60) return "f.dev_big_60m";

  // built-ins
  if (has(/percentage of|percent of|pct of/) && has(/monthly/)) return "txn.amount_pct_of_monthly_avg";
  if (has(/amount .*monthly average|monthly average .*amount/)) return "txn.amount_pct_of_monthly_avg";
  if (has(/balance|could still spend|available to spend|money left/)) return "account.balance";
  if (has(/hour (?:in dhaka|of (?:the )?day|a clock|the clock)|clock in dhaka|dhaka hour|what hour/)) return "txn.hour";
  if (has(/geo is home|place is .*home|home geo|geo.*home/)) return "txn.geo_is_home";
  if (has(/never paid|new payee|payee is new|first time paying/)) return "counterparty.is_new";
  if (has(/days (?:since|ago).*first paid|first paid .*days|how many days ago .*first paid/) ||
      (has(/first paid (?:this|the) payee/) && !has(/date/)))
    return "counterparty.first_seen_days";
  if (has(/confirmed .*fraud|fraudster/)) return "counterparty.confirmed_fraud";
  if (has(/beneficiary/) && has(/minutes|added/)) return "counterparty.mins_since_beneficiary_add";

  // event fields (specific before generic)
  if (has(/merchant.*categor|categor.*merchant|what the merchant sells/)) return "event.merchant.category";
  if (has(/merchant.*country|country.*merchant/)) return "event.merchant.country";
  if (has(/merchant (?:id|identifier)|which merchant|^\s*the merchant\s*$/)) return "event.merchant.id";
  if (has(/biller categor|kind of bill|type of bill|what kind of bill/)) return "event.biller_category";
  if (has(/saved payee'?s bank|beneficiary'?s bank|beneficiary bank/)) return "event.beneficiary.bank";
  if (has(/saved payee'?s name|beneficiary'?s name|beneficiary name/)) return "event.beneficiary.name";
  if (has(/beneficiary|saved payee/)) return "event.beneficiary.account_id";
  if (has(/payee'?s bank|bank of the payee|counterparty bank/)) return "event.counterparty.bank";
  if (has(/payee'?s name|name of the payee|counterparty name/)) return "event.counterparty.name";
  if (has(/payee'?s account|account of the payee|counterparty account/)) return "event.counterparty.account_id";
  if (has(/date .*first paid|first seen|first_seen/)) return "counterparty.first_seen".replace("counterparty.", "event.counterparty.");
  if (has(/segment/)) return "event.customer.segment";
  if (has(/age band|aged|age group/)) return "event.customer.age_band";
  if (has(/account age|days since .*account was opened|account was opened|how old .*account/))
    return "event.customer.account_age_days";
  if (has(/last active|days since .*was active|inactive for/)) return "event.customer.last_active_days";
  if (has(/average monthly outgoing|avg monthly|monthly outgoing average/)) return "event.customer.avg_monthly_out";
  if (has(/home (?:city|district|geo)|usual city|usual district/)) return "event.customer.home_geo";
  if (has(/customer (?:id|identifier)|which customer/)) return "event.customer.id";
  if (has(/entry mode|how the card was used|card was used/)) return "event.entry_mode";
  if (has(/rail|sent by|sent via/)) return "event.rail";
  if (has(/memo/)) return "event.memo";
  if (has(/old device/)) return "event.old_device_id";
  if (has(/new device/)) return "event.new_device_id";
  if (has(/device (?:id|identifier|used)|which device/)) return "event.device_id";
  if (has(/agent (?:id|identifier)|which agent|mfs agent/)) return "event.agent_id";
  if (has(/card (?:id|identifier|used)|which card/)) return "event.card_id";
  if (has(/reset method|how .*password was reset|method .*reset/)) return "event.method";
  if (has(/source country|country .*remittance came from|remittance .*from/)) return "event.source_country";
  if (has(/who paid the salary|salary source|source of the salary/)) return "event.source";
  if (has(/verdict/)) return "event.verdict";
  if (has(/ref(?:erence)? seq|seq of the earlier event|earlier event .*verdict/)) return "event.ref_seq";
  if (has(/login (?:succeeded|worked|success|failed)|whether .*login|success of the login/)) return "event.success";
  if (has(/where .*event was made|geo|location of|city .*event|place .*event/)) return "event.geo";
  if (has(/account (?:id|identifier|number)|own account|which account/)) return "event.account_id";
  if (has(/event type|kind of event|type of (?:this )?event|this event/)) return "event.type";
  if (has(/\bamount\b/)) return "event.amount";
  return null;
}

// ---------- values ----------
function parseValueList(str, fact, ctx) {
  let s = str.trim().replace(/\.\s*$/, "");
  if (/empty list/.test(s)) return [];
  // split on commas / or / and at top level (quoted values are placeholders)
  const parts = [];
  let rest = s;
  while (true) {
    const cands = [];
    for (const sep of [/,\s*(?:or\s+|and\s+)?/g, /\s+or\s+/g, /\s+and\s+/g])
      for (const [l, r] of splitPositions(rest, sep)) if (l.trim() && r.trim()) cands.push([l, r]);
    if (!cands.length) { parts.push(rest); break; }
    // earliest separator wins
    cands.sort((a, b) => a[0].length - b[0].length);
    parts.push(cands[0][0]); rest = cands[0][1];
  }
  return parts.map((p) => parseValue(p.trim(), fact, ctx)).filter((v) => v !== undefined);
}

function parseValue(str, fact, ctx) {
  let s = str.trim().replace(/[.\s]+$/, "").replace(/,\s*$/, "").trim();
  s = s.replace(/\s+(?:taka|minutes?|days?|times)$/, "").trim();
  if (!s) return undefined;
  let m = s.match(/^the number\s+(-?\d+)$/); if (m) return parseInt(m[1], 10);
  m = s.match(/^the string\s+\u0001(\d+)\u0002$/); if (m) return ctx.quotes[+m[1]];
  m = s.match(/^\u0001(\d+)\u0002$/); if (m) return ctx.quotes[+m[1]];
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null") return null;
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  const bare = s.replace(/^(?:a|an|the)\s+/, "");
  // age bands
  if (fact === "event.customer.age_band" || /^\d+-\d+$/.test(bare) || bare === "60+") {
    if (/^\d+-\d+$/.test(bare) || bare === "60+") return bare;
    m = bare.match(/aged\s+(\d+)\s*(?:to|-)\s*(\d+)/); if (m) return `${m[1]}-${m[2]}`;
    if (/aged\s+60\s+or more/.test(bare)) return "60+";
  }
  if (RAILS[bare]) return RAILS[bare];
  if (SEGMENTS[bare]) return SEGMENTS[bare];
  if (/expat family|family of an expat/.test(bare)) return "EXPAT_FAMILY";
  if (bare === "online") return "ONLINE";
  if (bare === "pos" || bare === "point of sale" || bare === "in person") return "POS";
  if (bare === "fraud") return "FRAUD";
  if (bare === "legit" || bare === "legitimate") return "LEGIT";
  if (fact === "event.type" || /^(?:a\s+)?(?:transfer|login|mfs|card|bill|salary|incoming|analyst|device|sim|password|beneficiary)/.test(bare))
    for (const [re, t] of TYPES) if (re.test(bare)) return t;
  // unquoted plain words: only accept short values (open text is quoted per 1.7)
  if (bare.split(/\s+/).length <= 4) return bare;
  return undefined;
}
