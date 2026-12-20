import assert from "node:assert/strict";
import test from "node:test";
import { evaluateIntake, lintRules } from "../../src/intake/gate.ts";
const spec = {
  minutes: 121,
  goals: "reduce cold load",
  acceptance: "npm test → passes",
  boundaries: "no API changes",
  alternatives: "lazy import",
};
test("block oversized and ambiguous work, record standing answers", () => {
  const report = evaluateIntake(spec, {});
  assert.match(report.failures.join(" "), /120.*assumptions/);
  assert.equal(report.aggregate, 0.2);
  const ready = evaluateIntake(
    {
      ...spec,
      parts: [
        { task: "a", minutes: 60 },
        { task: "b", minutes: 61 },
      ],
    },
    { positions: { assumptions: "Linux" } },
  );
  assert.deepEqual(ready.failures, []);
  assert.match(ready.decisions.assumptions[0]?.source ?? "", /architecture.yaml/);
  assert.throws(() => evaluateIntake({ ...spec, minutes: -1 }, {}));
  assert.throws(() => evaluateIntake(spec, { aggregate: 1.1 }));
  assert.equal(evaluateIntake(spec, { minutes: 150, dimension: 1 }).failures.length, 0);
});
test("lint flags mechanical prose, missing rationale, unbounded rules and missing verify outcomes", () => {
  const warnings = lintRules("- Never write files under dist/\n- Verify: `npm test`\n", 1).join("\n");
  for (const pattern of [/limit/, /mechanical/, /reason/, /expected/]) assert.match(warnings, pattern);
  assert.deepEqual(
    lintRules("- Prefer narrow changes — reviewers can isolate risks.\n- Verify: `npm test` → all pass", 80),
    [],
  );
});
test("only ask about blocking branches", () => {
  const partial = { ...spec, goals: ["fast", { question: "when?" }] };
  assert.equal(evaluateIntake(partial, {}).nextQuestion, "assumptions: assumptions");
  assert.equal(evaluateIntake({ ...partial, assumptions: "Linux" }, {}).nextQuestion, undefined);
});
