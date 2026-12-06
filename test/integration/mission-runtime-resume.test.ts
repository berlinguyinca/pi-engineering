/**
 * Operator recovery of a durably stopped mission
 * (EngineeringRuntime.resumeBlockedMission).
 *
 * The `mission` tool's `resume` action used to be the model-facing door into
 * this recovery; MEF Phase 6 Step 3 removed the tool, and `/mission resume`
 * plus the runtime entry point remain. What those tests pinned — the durable
 * stop requirement, the terminal-mission refusal, and the model-origin
 * exhausted-budget guard — is pinned here against the runtime directly, with
 * real runtime and real store.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { MissionStore } from "../../src/orchestration/missionStore.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";

const execFileAsync = promisify(execFile);

async function openRuntime(cwd: string): Promise<EngineeringRuntime> {
  await execFileAsync("git", ["init", "-q"], { cwd });
  await execFileAsync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init"],
    { cwd },
  );
  return EngineeringRuntime.open({ cwd, worker: new FakeWorkerExecutor({}) });
}

/**
 * A mission stopped with a durable stop: the only missions the runtime may
 * resume. The recovery decision is marked exhausted for the CURRENT
 * resumption generation so the model-origin guard sees it as spendable.
 */
async function stoppedMission(
  store: MissionStore,
  missionId: string,
  recovery: { recoveryId: string; classificationId: string; attempt: number; maxAttempts: number },
): Promise<void> {
  store.transitionMission(missionId, "CLASSIFYING");
  store.classifyFailure({
    classificationId: recovery.classificationId,
    missionId,
    taskId: null,
    executionId: null,
    category: "VALIDATION_FAILED",
    evidenceRefs: [],
    fingerprint: `sha256:${recovery.classificationId}`,
    summary: "validation keeps failing",
    classifiedAt: new Date().toISOString(),
  });
  const decision = store.planRecovery({
    recoveryId: recovery.recoveryId,
    missionId,
    classificationId: recovery.classificationId,
    action: "STOP",
    expectedMaterialChange: "budget exhausted",
    attempt: recovery.attempt,
    maxAttempts: recovery.maxAttempts,
    deadline: null,
    nextActionAt: new Date().toISOString(),
    status: "planned",
    decidedAt: new Date().toISOString(),
  });
  store.transitionRecovery(decision.recoveryId, "exhausted");
  store.stopMission(missionId, {
    reason: "validation keeps failing",
    preservedWork: [],
    attemptedRecoveries: [decision.recoveryId],
    resumeCondition: "operator decision",
  });
  await store.flush();
}

test("a mission with no durable stop cannot be resumed", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-resume-no-stop-"));
  try {
    const runtime = await openRuntime(root);
    const base = {
      repository: root,
      base_ref: await runtime.git!.headCommit(),
      risk_profile: "low" as const,
      workflow_class: "engineering" as const,
    };
    // A fresh mission starts WAITING_FOR_USER; a probe-parked one has a named
    // wait and no durable stop (the supervisor's own territory).
    const parked = runtime.missionStore!.createMission({
      ...base,
      title: "parked on a provider probe",
      goal: "no durable stop",
      user_request: "no durable stop",
    });
    runtime.missionStore!.transitionMission(parked.mission_id, "CLASSIFYING");
    runtime.missionStore!.classifyFailure({
      classificationId: "FC-probe-wait",
      missionId: parked.mission_id,
      taskId: null,
      executionId: null,
      category: "PROVIDER_TRANSIENT",
      evidenceRefs: [],
      fingerprint: "sha256:probe-wait",
      summary: "provider unavailable; probing",
      classifiedAt: new Date().toISOString(),
    });
    runtime.missionStore!.planRecovery({
      recoveryId: "RCV-probe-wait",
      missionId: parked.mission_id,
      classificationId: "FC-probe-wait",
      action: "PROBE_AND_BACKOFF",
      expectedMaterialChange: "provider recovers",
      attempt: 1,
      maxAttempts: 3,
      deadline: null,
      nextActionAt: new Date().toISOString(),
      status: "planned",
      decidedAt: new Date().toISOString(),
    });
    await runtime.missionStore!.flush();

    await assert.rejects(
      () => runtime.resumeBlockedMission(parked.mission_id),
      /has no current durable stop to resume/,
    );
    assert.equal(runtime.missionStore!.listMissionResumptions(parked.mission_id).length, 0);
    await runtime.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a terminal mission cannot be resumed", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-resume-terminal-"));
  try {
    const runtime = await openRuntime(root);
    const terminal = runtime.missionStore!.createMission({
      repository: root,
      base_ref: await runtime.git!.headCommit(),
      risk_profile: "low",
      workflow_class: "engineering",
      title: "already done",
      goal: "terminal",
      user_request: "terminal",
    });
    runtime.missionStore!.transitionMission(terminal.mission_id, "CLASSIFYING");
    runtime.missionStore!.transitionMission(terminal.mission_id, "CANCELED");
    await runtime.missionStore!.flush();

    await assert.rejects(
      () => runtime.resumeBlockedMission(terminal.mission_id),
      /is terminal \(CANCELED\) and cannot be resumed/,
    );
    await runtime.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a model-origin resume cannot spend an exhausted recovery budget, however often it is called", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-resume-exhausted-"));
  try {
    const runtime = await openRuntime(root);
    const store = runtime.missionStore!;
    const created = store.createMission({
      repository: root,
      base_ref: await runtime.git!.headCommit(),
      risk_profile: "low",
      workflow_class: "engineering",
      title: "exhausted",
      goal: "exhausted",
      user_request: "exhausted",
    });
    await stoppedMission(store, created.mission_id, {
      recoveryId: "RCV-exhausted",
      classificationId: "FC-exhausted",
      attempt: 3,
      maxAttempts: 2,
    });

    for (let call = 0; call < 5; call++) {
      await assert.rejects(
        () => runtime.resumeBlockedMission(created.mission_id, undefined, "model"),
        /recovery budget .* is exhausted; only the operator can resume it/,
      );
    }
    assert.equal(store.listMissionResumptions(created.mission_id).length, 0, "no resumption was created");
    await runtime.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#427: a mission known only to the durable store is resolved, not reported unknown", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-resume-durable-"));
  try {
    await execFileAsync("git", ["init", "-q"], { cwd: root });
    const runtime = await EngineeringRuntime.open({ cwd: root, worker: new FakeWorkerExecutor({}) });
    const store = runtime.missionStore!;

    // A mission written to the durable namespace but unknown to this live
    // session's in-memory registry — the #427 amnesia shape.
    const { MissionStore } = await import("../../src/orchestration/missionStore.ts");
    const { SessionEventStore } = await import("../../src/runtime/isolation/SessionEventStore.ts");
    const { resolveWorktreeIdentity } = await import("../../src/runtime/isolation/WorktreeIdentity.ts");
    const { resolveStateRoot, worktreeRuntimeDir } = await import("../../src/runtime/isolation/stateDir.ts");
    const identity = await resolveWorktreeIdentity(root);
    const eventsDir = join(worktreeRuntimeDir(resolveStateRoot(process.env), identity.worktreeId), "events");
    const other = SessionEventStore.open({
      eventsDir,
      sessionId: "other-session-427",
      worktreeId: identity.worktreeId,
    });
    const otherStore = MissionStore.open(other);
    otherStore.createMission({
      mission_id: "MSN-427durable",
      title: "written by another session",
      goal: "durable only",
      user_request: "durable only",
      repository: root,
      base_ref: "main",
      risk_profile: "low",
      workflow_class: "engineering",
    });
    await otherStore.flush();
    other.close();

    // The live projection must not report it Unknown: resolveMission reads the
    // durable log, and the resume path treats it as a real mission (it refuses
    // for want of a durable stop — never as unknown).
    assert.ok(store.resolveMission("MSN-427durable"), "a durable-known mission is never reported Unknown");
    await assert.rejects(() => runtime.resumeBlockedMission("MSN-427durable"), /has no current durable stop to resume/);
    await assert.rejects(
      () => runtime.resumeBlockedMission("MSN-never-existed"),
      /unknown mission MSN-never-existed/,
      "the truly unknown stays unknown",
    );
    await runtime.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
