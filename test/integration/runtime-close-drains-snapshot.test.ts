/**
 * close() must not return while a mission snapshot write is still in flight: a publish that
 * finds more changes queued starts the next one in the background, and before this fix that
 * write raced whoever removed the work directory next (ENOTEMPTY, pi-engineering pipeline 516).
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
