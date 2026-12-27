import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";

const execFileAsync = promisify(execFile);

/**
 * `pi-engineering mission submit` is gone, but a store may still hold a request it
 * left in NEW. The runtime must hand it to the operator, never start work on it.
 */
test("a leftover submitted request waits for the operator and starts no work", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-leftover-"));
  const previous = process.env.PI_AUTOSPEC_ENABLED;
  process.env.PI_AUTOSPEC_ENABLED = "1"; // the flag that used to start these
  let rt: EngineeringRuntime | undefined;
  try {
    const git = (...args: string[]) =>
      execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: root });
    await git("init", "-q");
    await git("commit", "--allow-empty", "-qm", "init");
    rt = await EngineeringRuntime.open({
      cwd: root,
      workDir: join(root, ".pi-eng"),
      worker: new FakeWorkerExecutor({}),
    });
    rt.missionSupervisor!.stop();
    const store = rt.missionStore!;
    const id = "MSN-ext-leftover1";
    store.createMission({
      mission_id: id,
      title: "leftover",
      goal: "a request nobody picked up",
      user_request: "a request nobody picked up",
      repository: root,
      base_ref: "",
      risk_profile: "low",
      workflow_class: "engineering",
    });

    await rt.missionSupervisor!.tick();
    await rt.missionSupervisor!.tick();

    assert.equal(store.getMission(id)!.status, "WAITING_FOR_USER");
    assert.equal(store.listTasks(id).length, 0);
    assert.equal(store.listExecutions(id).length, 0);
  } finally {
    await rt?.close();
    if (previous === undefined) delete process.env.PI_AUTOSPEC_ENABLED;
    else process.env.PI_AUTOSPEC_ENABLED = previous;
    await rm(root, { recursive: true, force: true });
  }
});
