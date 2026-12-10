import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "../src/server.js";
import { compileRuleset } from "./stub-parser.mjs";

// Organiser practice night, kept as a test fixture so a clean clone can run
// npm test. Test-only: the service in src/ never reads this file.
const fixture = new URL("./fixtures/Night_Watch_Night_0.json", import.meta.url);
const sibling = new URL(
  "../../problem-set/problem_set/Night_Watch_Night_0.json", import.meta.url);
const night0 = JSON.parse(readFileSync(
  existsSync(fixture) ? fixture : sibling, "utf8"));

test("Night 0 replay, wave order [4,3] sent concurrently", async (t) => {
  const server = createServer({ compileRuleset });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(base + "/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const send = async (d) => {
    const res = await fetch(base + "/decide", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(d.event),
    });
    return { d, status: res.status, body: await res.json() };
  };
  const check = ({ d, status, body }) => {
    assert.equal(status, d.status, `seq ${d.event.seq} status`);
    const { explanation, ...rest } = body;
    const { explanation: _exp, ...expected } = d.body;
    assert.deepEqual(rest, expected, `seq ${d.event.seq} body`);
    if ("explanation" in d.body) assert.equal(typeof explanation, "string");
  };

  const deliveries = night0.deliveries;
  let i = 0;
  while (i < deliveries.length) {
    const d = deliveries[i];
    if (d.wave === "ooo") {
      const block = deliveries.filter((x) => x.wave === "ooo" && x.block === d.block);
      const order = night0.waves[d.block].order; // [4,3]
      const bySeq = new Map(block.map((x) => [x.event.seq, x]));
      const results = await Promise.all(order.map((seq) => send(bySeq.get(seq))));
      results.forEach(check);
      i += block.length;
    } else {
      check(await send(d));
      i++;
    }
  }
});
