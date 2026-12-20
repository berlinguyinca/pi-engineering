import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { report } from "../../scripts/token-economy.ts";
test("missing or duplicated jobs invalidate the comparison", () => {
  const corpus = JSON.parse(readFileSync("docs/evidence/token-economy.json", "utf8"));
  assert.equal(report(corpus).length, 6);
  assert.throws(() => report(corpus.slice(1)));
  assert.throws(() => report([...corpus.slice(1), corpus[1]]));
});
import { executionReport } from "../../scripts/token-execution.ts";
test("execution report binds proof to a complete matrix and rejects inconsistent verdicts", () => {
  const file = readFileSync("docs/evidence/token-execution.json", "utf8");
  const corpus = JSON.parse(file);
  const rows = executionReport(corpus);
  assert.equal(rows.length, 6);
  assert.ok(rows.every((row) => !row.eligible));
  assert.deepEqual(rows[1]?.passed, [false, true, true]);
  for (const field of ["before", "after"]) {
    const broken = JSON.parse(file);
    broken[0][field] = "";
    assert.throws(() => executionReport(broken));
  }
  assert.throws(() => executionReport(corpus.slice(1)));
  corpus[0].decision.id = corpus[1].decision.id;
  assert.throws(() => executionReport(corpus));
});
