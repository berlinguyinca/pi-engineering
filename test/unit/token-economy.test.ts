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
