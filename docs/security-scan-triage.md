# Security scan triage

GitHub AI code scanning raised 9 alerts on `main` (10 Dec 2026). Each was
triaged against the Night Watch problem statement and rule language. The
graded contract is `GET /health` and `POST /decide` for an unauthenticated
automated grader; valid grader traffic must stay byte-identical, so fixes
below only change behaviour for abusive/pathological input the grader
never sends (several nights at once, bursts of about 30, 8s per request).

![GitHub code scanning: 9 open alerts](code-scanning-alerts.svg)

Short version: we fixed the genuine ones (resource limits, parser
complexity, excessive iteration), hardened input validation, and
documented the rest as false positives by design below. Fixes are
covered by `test/security.test.mjs`; the graded API is unchanged.

| # | Alert | Verdict |
|---|-------|---------|
| 1 | CWE-20 Improper Input Validation (`src/server.js`) | Partly genuine — hardened |
| 2 | CWE-697 Incorrect Comparison (`src/parser.js`) | False positive |
| 3 | CWE-682 Incorrect Calculation (`src/server.js`) | False positive — hardened anyway |
| 4 | CWE-770 Resource Allocation Without Limits (`src/server.js`, body) | Fixed |
| 5 | CWE-407 Inefficient Algorithmic Complexity (`src/parser.js`) | Genuine risk — fixed |
| 6 | CWE-834 Excessive Iteration (`src/server.js`, gap skip) | Genuine — fixed |
| 7 | CWE-362 Race Condition (`src/server.js`) | False positive by design |
| 8 | CWE-306 Missing Authentication (`src/server.js`) | False positive by design |
| 9 | CWE-770 Resource Allocation Without Limits (`src/server.js`, sessions) | Fixed |

## 1. CWE-20 — Improper Input Validation

Event validation was already spec-exact and extensive (envelope, required
fields, types, enums, timestamps, amounts, account existence; invalid
events change no state and do not take their seq turn). The genuine gap
was resource-shaped input, now bounded: 1MB request-body cap, at most
10,000 accounts and 1,000 rules per ruleset (`INVALID_FIELD` beyond), and
safe-integer checks (below). Valid grader events are a few KB and are
unaffected.

## 2. CWE-697 — Incorrect Comparison

False positive. There is no loose equality (`==`/`!=`) anywhere in
`src/`. Comparisons are deliberately strict because the rule language
requires it: booleans are not numbers, `"7000"` is not `7000`, and a
type-mismatched `neq`/`not_in` leaf is false (Rule Language section 1.4).
The `aged 60 or more` → age band `"60+"` idiom is a published-enum
convention, not a numeric comparison.

## 3. CWE-682 — Incorrect Calculation

False positive. Money is integer Taka end to end; the only divisions are
the spec-defined `floor(amount * 100 / max(1, avg_monthly_out))`, whole
minutes rounded down, and calendar-day differences. Hardened anyway:
integer fields must now be safe integers (`Number.isSafeInteger`), so a
value too large to represent exactly is rejected as `INVALID_FIELD`
instead of being silently rounded.

## 4 + 9. CWE-770 — Allocation of Resources Without Limits (x2)

Fixed. Bounds, all far above grader load:

- Request body: 1MB cap in bytes; larger bodies get
  `400 {"error":"MALFORMED_JSON"}` and the connection is dropped.
  Header/request timeouts set (10s / 15s).
- Sessions: at most 5,000 retained. Beyond that, the oldest ended night
  is evicted first (so `SESSION_END` duplicates stay answerable until
  the cap is actually reached), then the oldest overall. The grader runs
  several nights at once over a 48-hour window.
- Buffered out-of-order events: at most 1,000 per session (grader bursts
  are about 30). The next seq is always accepted so draining can never
  be blocked by the cap.
- Accounts per night and rules per ruleset capped as in item 1.

## 5. CWE-407 — Inefficient Algorithmic Complexity (parser)

Genuine risk, fixed. The English rule compiler backtracks over split
positions (memoised). Desk texts are a sentence or two with at most 5
nesting levels, but pathological text could have burned the grader's 8s
budget. Guards now fail compilation fast, which the service already
answers as `422 COMPILATION_FAILED` per the spec: rule text at most
4,000 characters, at most 200 rules per ruleset, parse-step budget,
nesting-depth cap, and a 2s per-rule deadline. All 57 parser tests,
including the exact Night 0 compilations, still pass unchanged.

## 6. CWE-834 — Excessive Iteration (gap skip)

Genuine, fixed. When a gap timed out, the service iterated seq-by-seq
from `nextSeq` to the smallest buffered seq, adding each to a skipped
set — an event with seq 1,000,000,000 would have hung the process. The
skipped set was redundant: a skipped seq is always below `nextSeq` once
the gap is given up, and `seq < nextSeq` already answers
`409 STALE_SEQ`. Gap skipping is now O(1). Regression test covers a
10^9 seq jump plus stale, duplicate, and payload-mismatch semantics.

## 7. CWE-362 — Race Condition

False positive by design. Node is single-threaded and every session has
a serial promise chain: buffered events are processed one at a time in
seq order, and state mutations inside processing are synchronous (rule
compilation is awaited inside the chain, never beside it). Duplicate
detection and buffering happen synchronously before any `await`, so two
concurrent deliveries of the same seq cannot both be processed; the
second gets the stored/buffered response or `PAYLOAD_MISMATCH`. The
30-request concurrent rush test verifies seq order decides the ledger.

## 8. CWE-306 — Missing Authentication

False positive by design; authentication must **not** be added. The
problem statement defines an unauthenticated grader that calls
`GET /health` and `POST /decide` with no credentials — requiring auth
would fail every graded check. All data is synthetic (fictional bank, no
real customers, no payment system), the service holds no secrets, and
the human dashboard is read-only apart from a bounded in-browser
simulation (capped events/concurrency, fresh session id). Abuse is
bounded by the caps in items 4 and 9 instead.

## Verification

After these fixes: parser tests 57/57, core + security tests 13/13
(including new regression tests for the huge seq gap, body cap, session
eviction, buffer cap, and parser guards), hardening synthetics 58/58 and
13/13, simulation invariants 21/21, and Night 0 replay exact locally and
against the live deployment.

## Rescan after hardening (12 open, 3 closed)

The AI scan re-ran on the hardening commit and re-raised variants of
already-triaged patterns at shifted line numbers, plus three new ones.
Verdicts: CWE-20, CWE-697, CWE-407 (parser), CWE-362 and CWE-306 are
repeats of items 1, 2, 5, 7 and 8 above — same reasoning, no code
contorted to silence the scanner (auth in particular must not be
added). CWE-407 in `src/dashboard.js` points at a CSS line; the
in-browser simulation is already capped (events, concurrency, fresh
session id). The CWE-770/CWE-400 cluster at session creation and
history append had one genuine remainder: retained per-session state
(history, stored responses, holds) was unbounded within a session.
Full-night history is required for features and duplicates, so it is
now bounded generously at 100,000 processed events per session — far
above any grader night; duplicates of processed seqs are still
answered. CWE-1339 (precision) was partly genuine: `amount * 100` and
feature sums can pass 2^53 for safe-integer amounts, so
`txn.amount_pct_of_monthly_avg` and sum features now accumulate in
BigInt, and the max feature loops instead of spreading a history into
`Math.max(...)` (stack-overflow risk). Spec values unchanged.
