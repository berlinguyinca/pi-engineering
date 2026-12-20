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

import { disciplinePanel } from "../../src/taskDiscipline/panel.ts";
test("disabled or unavailable contract cannot yield an enforcement claim", () => {
  assert.equal(disciplinePanel({ PI_TASK_DISCIPLINE: "off", PI_TASK_CONTRACT_FILE: "package.json" }), undefined);
  assert.equal(
    disciplinePanel({ PI_TASK_DISCIPLINE: "enforce_all", PI_TASK_CONTRACT_FILE: "package.json" }),
    undefined,
  );
});

import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { disciplineFromEnv } from "../../src/taskDiscipline/config.ts";
import { TaskDiscipline } from "../../src/taskDiscipline/hook.ts";
import { panelReader } from "../../src/taskDiscipline/panel.ts";
import { requestReview } from "../../src/taskDiscipline/review.ts";
test("panel cache resists caller mutation and notices appended decisions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "summary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "contract.json");
  const log = join(root, "audit");
  const env = { PI_TASK_DISCIPLINE: "enforce_all", PI_TASK_CONTRACT_FILE: file, PI_TASK_DISCIPLINE_LOG: log };
  const read = panelReader(env);
  assert.equal(read(), undefined);
  writeFileSync(
    file,
    JSON.stringify({
      taskId: "task",
      missionId: "m",
      objective: "guide",
      mode: "implementation",
      readRoots: [],
      writeRoots: [],
      allowedHosts: [],
      externalEffects: [],
      acceptanceCriteria: ["pass"],
      policyRevision: 1,
    }),
  );
  const gate = new TaskDiscipline(disciplineFromEnv(env)!);
  assert.deepEqual(read()?.recentDenials, []);
  const call = { toolName: "write", cwd: process.cwd(), toolCallId: "first", input: { path: "guide.md" } };
  const d = gate.check(call)!;
  await requestReview(file, log, d.id, "test evidence");
  const first = read()!;
  assert.equal(first.recentReviews[0]?.deniedAction, d.id);
  first.recentDenials.pop();
  assert.equal(read()?.recentDenials[0]?.toolCallId, "first");
  gate.check({ ...call, toolCallId: "second" });
  assert.equal(read()?.recentDenials[0]?.toolCallId, "second");
  appendFileSync(log, "incomplete");
  const summary = read()!;
  assert.equal(summary.historyUnavailable, true);
  assert.equal(summary.recentReviews.length, 1);
  assert.equal(summary.recentDenials.length, 2);
});
