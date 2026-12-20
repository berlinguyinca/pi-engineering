import assert from "node:assert/strict";
import test from "node:test";
import { decide, grade } from "../../scripts/handoff-vs-compaction.ts";

test("reject partial pairs and avoid selecting a faster but less correct handoff", () => {
  assert.throws(() => decide([]));
  const compact = { correct: true, tokens: 200, ms: 800 };
  const handoff = { correct: true, tokens: 100, ms: 400 };
  const pairs = [0, 1, 2, 3, 4, 5].map((id) => ({ id, handoff, compact }));
  assert.equal(decide(pairs), "handoff");
  assert.equal(decide(pairs.map((p) => ({ ...p, handoff: compact, compact: handoff }))), "compact");
  assert.throws(() => decide(pairs.map((p) => ({ ...p, handoff: { ...handoff, tokens: -1 } }))));
  assert.throws(() => decide([...pairs.slice(0, 5), pairs[1]!]));
  assert.equal(decide([...pairs.slice(0, 5), { id: 5, handoff: { ...handoff, correct: false }, compact }]), "compact");
  assert.equal(decide(pairs.map((p) => ({ ...p, handoff: { ...handoff, ms: 900 } }))), "inconclusive");
});
test("grade only an exact continuation answer", () => {
  assert.equal(grade(" 42\n", "42"), true);
  assert.equal(grade("142", "42"), false);
});
