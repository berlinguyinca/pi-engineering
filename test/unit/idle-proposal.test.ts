import assert from "node:assert/strict";
import test from "node:test";
import { chooseIdle, parseIdle } from "../../src/work/idleProposal.ts";
test("idle selection honors enabled categories, completed proposals and priority", () => {
  const queue = parseIdle({
    secondsPerDay: 60,
    enabled: ["docs", "tests"],
    items: ["tests", "docs", "meta"].map((category) => ({ category, id: category, prompt: "review", files: [] })),
  });
  assert.equal(chooseIdle(queue, [])?.id, "docs");
  assert.equal(chooseIdle(queue, ["docs"])?.id, "tests");
  assert.ok(!chooseIdle(queue, ["docs", "tests"]));
  for (const secondsPerDay of [0, -1, 1.1, 999999]) assert.throws(() => parseIdle({ ...queue, secondsPerDay }));
  assert.throws(() => parseIdle({ ...queue, items: [queue.items[0], queue.items[0]] }));
});
