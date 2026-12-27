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

import { disciplinePanel } from "../../src/taskDiscipline/panel.ts";
test("the discipline panel limits history and omits paths and evidence", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "contract-panel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "contract.json");
  const c = {
    taskId: "t",
    missionId: "match",
    objective: "private objective",
    mode: "implementation",
    policyRevision: 1,
    readRoots: [],
    writeRoots: [],
    allowedHosts: [],
    externalEffects: [],
    acceptanceCriteria: ["pass"],
  };
  writeFileSync(file, JSON.stringify(c));
  const env = { PI_TASK_DISCIPLINE: "enforce_all", PI_TASK_CONTRACT_FILE: file };
  const gate = new TaskDiscipline(disciplineFromEnv(env)!);
  const panel = () => disciplinePanel(env);
  for (let i = 0; i < 120; i++)
    gate.check({ toolName: "write", toolCallId: `tc-${i}`, cwd: process.cwd(), input: { path: "private.md" } });
  const summary = panel()!;
  assert.equal(summary.recentDenials.length, 5);
  assert.equal(summary.recentDenials[0]!.toolCallId, "tc-119");
  assert.equal(summary.truncated, true);
  assert.doesNotMatch(JSON.stringify(summary), /private|objective/);
  const req = await requestReview(
    file,
    join(root, "decisions.jsonl"),
    summary.recentDenials[0]!.id,
    "private evidence",
  );
  await resolveReview(file, join(root, "decisions.jsonl"), req.id, req.digest, "approved");
  assert.equal(panel()?.revision, 2);
  assert.notEqual(panel()?.contractHash, summary.contractHash);
  assert.equal(panel()?.recentReviews[0]?.type, "ScopeExpansionResolved");
  assert.doesNotMatch(JSON.stringify(panel()), /private|objective/);
  writeFileSync(join(root, "decisions.jsonl"), "broken");
  assert.equal(panel()?.historyUnavailable, true);
  assert.equal(panel()?.recentReviews[0]?.type, "ScopeExpansionResolved");
});
