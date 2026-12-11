/**
 * close() must not return while a mission snapshot write is still in flight: a publish that
 * finds more changes queued starts the next one in the background, and before this fix that
 * write raced whoever removed the work directory next (ENOTEMPTY, pi-engineering pipeline 516).
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SNAPSHOT_LOCK_FILENAME } from "../../src/orchestration/snapshotLock.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";

test("close() returns only after the last snapshot write has landed, and nothing writes after it", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-close-drain-"));
  const workDir = join(root, ".pi-eng");
  try {
    const runtime = await EngineeringRuntime.open({ cwd: root, workDir, worker: new FakeWorkerExecutor({}) });
    const mission = runtime.missionStore!.createMission({
      title: "drain",
      goal: "x".repeat(2_000_000), // a large snapshot keeps each write in flight long enough to race
      user_request: "close while publishing",
      repository: root,
      base_ref: "",
      risk_profile: "low",
      workflow_class: "engineering",
    });
    runtime.missionObservability!.missionCreated(mission.mission_id, mission.title);
    // Start a publish, then dirty it again so its completion starts another one in the background.
    void runtime.publishMissionSnapshot();
    for (let i = 0; i < 5; i++) void runtime.publishMissionSnapshot();

    await runtime.close();

    const leftovers = (await readdir(workDir)).filter((n) => n.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "no snapshot temp file is still being written");
    const snapshot = join(workDir, "orchestration-snapshot.json");
    const before = (await stat(snapshot)).mtimeMs;
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await stat(snapshot)).mtimeMs, before, "nothing rewrote the snapshot after close()");
    assert.equal(await runtime.publishMissionSnapshot(), null, "a closed runtime publishes nothing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("close() still returns when another live process holds the snapshot publisher lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-close-held-lock-"));
  const workDir = join(root, ".pi-eng");
  try {
    const runtime = await EngineeringRuntime.open({ cwd: root, workDir, worker: new FakeWorkerExecutor({}) });
    const mission = runtime.missionStore!.createMission({
      title: "held",
      goal: "close under a held lock",
      user_request: "close under a held lock",
      repository: root,
      base_ref: "",
      risk_profile: "low",
      workflow_class: "engineering",
    });
    runtime.missionObservability!.missionCreated(mission.mission_id, mission.title);
    // The parent process (the test runner) is alive and never releases this lock: every publish
    // gives up and, before the fix, immediately restarted, so close() waited forever.
    await writeFile(join(workDir, SNAPSHOT_LOCK_FILENAME), JSON.stringify({ pid: process.ppid, atMs: Date.now() }));
    void runtime.publishMissionSnapshot();

    const started = Date.now();
    const outcome = await Promise.race([
      runtime.close().then(() => "closed"),
      new Promise((r) => setTimeout(() => r("hung"), 30_000).unref()),
    ]);
    assert.equal(outcome, "closed", "close() must not wait on a lock it can never take");
    assert.ok(Date.now() - started < 20_000, `close() took ${Date.now() - started} ms`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
