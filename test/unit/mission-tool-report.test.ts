/**
 * The mission report for a mission that did not complete (session review: a
 * BLOCKED result was three lines with no way forward).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MissionStore } from "../../src/orchestration/missionStore.ts";
import { JsonlEventStore } from "../../src/platform/eventstore/jsonl.ts";
import { missionReportLines } from "../../src/tools/missionReport.ts";

function blockedMission() {
  const store = MissionStore.open(JsonlEventStore.inMemory());
  const mission = store.createMission({
    title: "Add a health endpoint",
    goal: "Add a health endpoint",
    user_request: "Add a health endpoint",
    repository: ".",
    base_ref: "base",
    risk_profile: "low",
    workflow_class: "engineering",
  });
  const failed = store.createTask({
    mission_id: mission.mission_id,
    kind: "agent",
    role: "implementer",
    objective: "Implement GET /health returning build info",
    mutates_repo: true,
  });
  store.transitionTask(failed.task_id, "READY");
  store.transitionTask(failed.task_id, "RUNNING");
  store.transitionTask(failed.task_id, "FAILED", "system", {
    failure_reason: "backend reported failed: configured wall-clock limit reached after 1800s",
  });
  store.checkpointTask({
    checkpointId: "CHK-1",
    executionId: "EXC-1",
    missionId: mission.mission_id,
    taskId: failed.task_id,
    repoId: "repo-1",
    baseSha: "base-sha",
    candidateSha: "0123456789abcdef",
    branch: "pi-eng-orch-TSK-health",
    worktree: "/tmp/pi-eng-preserved-health",
    committedChanges: ["src/health.ts"],
    preservedUncommittedChanges: [],
    completedDeliverables: ["route"],
    remainingDeliverables: ["build info payload", "tests for /health"],
    acceptanceIds: [],
    validationEvidenceRefs: [],
    artifactRefs: [],
    artifactHashes: [],
    workerId: "worker",
    sessionId: "session",
    model: "local/local",
    sequence: 1,
    missionGeneration: 0,
    candidateGeneration: 0,
    fencingToken: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
  });
  store.transitionMission(mission.mission_id, "CLASSIFYING");
  store.transitionMission(mission.mission_id, "BLOCKED");
  store.stopMission(mission.mission_id, {
    reason: "recovery budget exhausted for the timed-out implementer",
    preservedWork: ["pi-eng-orch-TSK-health"],
    attemptedRecoveries: ["RCV-1"],
    resumeCondition: "provide new material evidence or increase the approved recovery budget",
  });
  return { store, missionId: mission.mission_id };
}

test("a BLOCKED mission report names preserved work, failed tasks, remaining deliverables and a next step", () => {
  const { store, missionId } = blockedMission();
  const text = missionReportLines(store, missionId).join("\n");
  assert.match(text, /pi-eng-orch-TSK-health/, "preserved branch");
  assert.match(text, /0123456/, "preserved checkpoint commit");
  assert.match(text, /configured wall-clock limit/, "failed-task reason");
  assert.doesNotMatch(text, /execution budget exhausted/, "time is never reported as an exhausted budget");
  assert.match(
    text,
    /Elapsed: .* · last activity .* ago · stage BLOCKED/,
    "a stopped mission still shows its timeline",
  );
  assert.match(text, /build info payload/, "remaining deliverables");
  assert.match(text, /Next step:.*resume/i, "explicit next step");
  assert.match(text, new RegExp(`/mission resume ${missionId}`), "the next step names the slash command");
  assert.match(text, new RegExp(missionId));
});

test("a failed task with no recorded reason is named from its execution outcome, never as 'no reason recorded'", () => {
  const store = MissionStore.open(JsonlEventStore.inMemory());
  const mission = store.createMission({
    title: "Fix the mission",
    goal: "Fix the mission",
    user_request: "Fix the mission",
    repository: ".",
    base_ref: "base",
    risk_profile: "low",
    workflow_class: "engineering",
  });
  const failed = store.createTask({
    mission_id: mission.mission_id,
    kind: "agent",
    role: "implementer",
    objective: "Implement the fix",
    mutates_repo: true,
  });
  const execution = store.createExecution({
    task_id: failed.task_id,
    backend: "agent",
    mission_id: mission.mission_id,
  });
  store.transitionTask(failed.task_id, "READY");
  store.transitionTask(failed.task_id, "RUNNING", "system", { assigned_execution_id: execution.execution_id });
  store.setExecutionStatus(execution.execution_id, "FAILED", { exit_status: "connection_error" });
  store.transitionTask(failed.task_id, "FAILED");
  store.transitionMission(mission.mission_id, "CLASSIFYING");
  store.transitionMission(mission.mission_id, "BLOCKED");

  const lines = missionReportLines(store, mission.mission_id);
  assert.ok(
    lines.some((line) => line.includes(failed.task_id) && line.includes(`execution ${execution.execution_id} ended`)),
    lines.join("\n"),
  );
  assert.ok(!lines.some((line) => line.includes("no reason recorded")), lines.join("\n"));

  // With no execution outcome either, the last failure classification names it.
  const classified = MissionStore.open(JsonlEventStore.inMemory());
  const classifiedMission = classified.createMission({
    title: "Fix the mission",
    goal: "Fix the mission",
    user_request: "Fix the mission",
    repository: ".",
    base_ref: "base",
    risk_profile: "low",
    workflow_class: "engineering",
  });
  const deadTask = classified.createTask({
    mission_id: classifiedMission.mission_id,
    kind: "agent",
    role: "implementer",
    objective: "Implement the fix",
    mutates_repo: true,
  });
  classified.transitionTask(deadTask.task_id, "READY");
  classified.transitionTask(deadTask.task_id, "FAILED");
  classified.classifyFailure({
    classificationId: "FC-connection",
    missionId: classifiedMission.mission_id,
    taskId: deadTask.task_id,
    executionId: null,
    category: "PROVIDER_TRANSIENT",
    evidenceRefs: [],
    fingerprint: "sha256:connection",
    summary: "Stream ended without finish_reason",
    classifiedAt: new Date().toISOString(),
  });
  const linesWithoutExecution = missionReportLines(classified, classifiedMission.mission_id);
  assert.ok(
    linesWithoutExecution.some((line) => line.includes("PROVIDER_TRANSIENT: Stream ended without finish_reason")),
    linesWithoutExecution.join("\n"),
  );
});
