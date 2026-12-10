# Night Watch

Byte City AI Hackathon (RUET CSE Fest 2K27), Mission 01 online preliminary.
A real-time fraud rule engine service for Byte City Bank.

## Setup

```bash
npm install   # zero dependencies; nothing to fetch
npm start     # listens on $PORT (default 3000)
npm test      # node --test: Night 0 replay + core tests
```

Endpoints:

- `GET /health` -> `{"status":"ok"}`
- `POST /decide` -> one event JSON in, one decision JSON out

## Tech stack

- Node.js (>=18), plain `node:http`, ES modules, **zero dependencies**.
- Single long-lived process. All state (per-session balances, holds,
  freezes, history, stored responses) is in memory, keyed by `session_id`.
  Deploy exactly **one instance** (see `render.yaml`: `numInstances: 1`);
  serverless/multi-instance hosting would split session state.
- `src/server.js` — HTTP, validation, per-session seq ordering with
  out-of-order buffering and gap timeout, duplicate/stale handling,
  the money pipeline (credit in, frozen, insufficient funds, rules,
  hold capacity per Dhaka hour, freeze, apply/store), analyst verdicts,
  and every built-in fact and keyword-table feature computed from
  processed history in seq order.
- `src/parser.js` — compiles each English ruleset into
  `{default, rules:[{id,priority,enabled,when,then,stop}]}` via
  `compileRuleset(ruleset)`. If compilation throws, the service answers
  `422 {"error":"COMPILATION_FAILED"}` per Rule Language §1.8
  (failed SESSION_START: night exists, default applies; failed
  RULES_UPDATE: previous ruleset stays).

## AI tools used

Built with AI coding assistants (Muse) during the contest window, as
allowed by the rulebook. All code was written after the problem was
revealed at 6:00 PM on 10 December 2026.
