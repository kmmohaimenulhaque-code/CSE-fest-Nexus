// TEST-ONLY stub for src/parser.js (teammate writes the real one).
// - If rule text is JSON, it is the compiled {when,then,stop}.
// - Night 0 rules are mapped by id to the compiled form printed in
//   Rule Language §1.7.
const NIGHT0 = {
  "R-ATO-02": {
    when: { all: [
      { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
      { fact: "counterparty.is_new", op: "eq", value: true },
      { any: [
        { fact: "event.amount", op: "gte", value: 50000 },
        { fact: "f.out_count_10m", op: "gte", value: 1 },
      ]},
    ]},
    then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
    stop: true,
  },
  "R-ATO-03": {
    when: { all: [
      { fact: "f.failed_logins_45m", op: "gte", value: 2 },
      { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
    ]},
    then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER" },
    stop: false,
  },
};

export function compileRuleset(ruleset) {
  return {
    default: ruleset.default,
    rules: ruleset.rules.map((r) => {
      let compiled;
      if (r.text.trim().startsWith("{")) compiled = JSON.parse(r.text);
      else if (NIGHT0[r.id]) compiled = NIGHT0[r.id];
      else throw new Error("stub cannot parse: " + r.id);
      return { id: r.id, priority: r.priority, enabled: r.enabled, ...compiled };
    }),
  };
}
