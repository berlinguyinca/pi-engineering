import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decide, grade } from "../../scripts/handoff-vs-compaction.ts";
test("check both arms of each observed pair against the fixture answer", () => {
  const data = JSON.parse(
    readFileSync(new URL("../../docs/evidence/handoff-vs-compaction.json", import.meta.url), "utf8"),
  );
  assert.equal(data.decision, decide(data.pairs));
  const expected = ["52", "v2.9.0", "8012", "v5.1.6", "348", "delta"];
  for (const pair of data.pairs) {
    for (const arm of [pair.handoff, pair.compact]) {
      assert.equal(arm.correct, grade(arm.answer, expected[pair.id]!));
      assert.ok(arm.tokens > arm.transferTokens && arm.ms > 0);
    }
    assert.equal(pair.handoff.transferTokens, 0);
    assert.ok(pair.compact.transferTokens > 0);
  }
});
