import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { disciplineFromEnv } from "../../src/taskDiscipline/config.ts";
import { TaskDiscipline } from "../../src/taskDiscipline/hook.ts";
import { missionDecisions, requestReview, resolveReview } from "../../src/taskDiscipline/review.ts";
test("operator approval changes only the requested target on the next call", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "contract.json");
  const log = join(root, "decisions.jsonl");
  const c = {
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
  };
  writeFileSync(file, JSON.stringify(c));
  const gate = new TaskDiscipline(
    disciplineFromEnv({ PI_TASK_DISCIPLINE: "enforce_all", PI_TASK_CONTRACT_FILE: file })!,
  );
  const call = {
    toolName: "write",
    toolCallId: "tc",
    cwd: process.cwd(),
    input: { path: "guide.md", content: "docs" },
  };
  const d = gate.check(call)!;
  const request = await requestReview(file, log, d.id, "documentation assertion failed");
  await assert.rejects(resolveReview(file, log, request.id, "wrong", "approved"));
  assert.equal(gate.check(call)?.verdict, "deny");
  await resolveReview(file, log, request.id, request.digest, "approved");
  assert.equal(gate.check(call)?.verdict, "allow");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).policyRevision, 2);
  assert.equal(gate.check({ ...call, input: { path: "other.md" } })?.verdict, "deny");
  await assert.rejects(resolveReview(file, log, request.id, request.digest, "approved"));
  assert.equal(missionDecisions(log, "m").filter((r) => r.toolCallId === "tc").length, 4);
  assert.equal(missionDecisions(log, "other").length, 0);
});
