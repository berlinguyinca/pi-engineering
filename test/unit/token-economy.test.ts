import assert from "node:assert/strict";
import test from "node:test";
import { eligible, projectOutput } from "../../scripts/token-economy.ts";
test("slicing retains matching lines, compression retains recovery and repeat requests are counted", () => {
  const text = `${"\u001b[31mnoise\u001b[0m\n".repeat(100)}target = 42`;
  assert.match(projectOutput(text, "slice", "target", false), /target = 42/);
  assert.equal(projectOutput(text, "slice", "target", false).split("\n").length, 4);
  assert.match(projectOutput(text, "compress", "target", false), /recover/);
  assert.match(projectOutput(text, "dedup", "target", true), /already/);
  assert.equal(projectOutput(text, "baseline", "target", true), text);
});
test("savings alone cannot qualify a treatment", () => {
  const base = { tokens: 100, passed: [true, false], reads: 1 };
  assert.ok(eligible(base, { ...base, tokens: 80 }));
  for (const change of [{ tokens: 81 }, { reads: 2 }, { passed: [false, true] }])
    assert.ok(!eligible(base, { ...base, tokens: 50, ...change }));
});

import { auditTrial, changeNumber } from "../../scripts/token-execution.ts";
test("edits are limited to a single number in the pinned assignment", () => {
  assert.equal(changeNumber("a = 1_000;", "a = ", "20"), "a = 20;");
  for (const n of ["0", "-10", "42;exit()", "2e3", "4\n"]) assert.throws(() => changeNumber("a = 1;", "a = ", n));
  assert.throws(() => changeNumber("b = 2;", "a = ", "55"));
});
test("invalid records cannot enter the token totals", () => {
  assert.throws(() => auditTrial(JSON.parse("{}")));
});
