import assert from "node:assert/strict";
import test from "node:test";
import { parseContract } from "../../src/taskDiscipline/contract.ts";
import { evaluate } from "../../src/taskDiscipline/engine.ts";
import { blockMessage } from "../../src/taskDiscipline/hook.ts";
import { scopeRequest } from "../../src/taskDiscipline/review.ts";
test("denied target generates only a minimal request bound to mission and revision", () => {
  const c = parseContract({
    taskId: "task",
    missionId: "m",
    objective: "docs",
    mode: "implementation",
    readRoots: [],
    writeRoots: [],
    allowedHosts: [],
    externalEffects: [],
    acceptanceCriteria: ["pass"],
    policyRevision: 1,
  });
  const d = evaluate(
    c,
    { toolName: "write", toolCallId: "tc", cwd: process.cwd(), input: { path: "test.md", content: "test" } },
    { mode: "enforce_all" },
  );
  assert.throws(() => scopeRequest(c, { ...d, deniedTarget: process.cwd() }, "directory"));
  assert.equal(
    evaluate(
      c,
      { toolName: "bash", input: { cwd: "$INVALID", command: "pwd" }, cwd: process.cwd() },
      { mode: "enforce_all" },
    ).rule,
    "path.unresolved",
  );
  assert.equal(d.missionId, "m");
  assert.match(blockMessage(d), new RegExp(`request ${d.id}`));
  const r = scopeRequest(c, d, "failing docs test");
  assert.deepEqual(r.requestedScope, { writeRoots: [`${process.cwd()}/test.md`] });
  assert.equal(r.policyRevision, 2);
  assert.throws(() => scopeRequest({ ...c, missionId: "other" }, d, "bad"));
  assert.throws(() => scopeRequest({ ...c, policyRevision: 2 }, d, "stale"));
  assert.throws(() => scopeRequest(c, { ...d, rule: "write.protected" }, "protected"));
});
