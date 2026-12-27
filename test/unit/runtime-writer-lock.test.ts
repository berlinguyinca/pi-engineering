import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { resolveRuntimeBinding } from "../../src/runtime/isolation/RuntimeBinding.ts";
import { RuntimeSession } from "../../src/runtime/isolation/RuntimeSession.ts";
import { SessionEventStore } from "../../src/runtime/isolation/SessionEventStore.ts";
import { resolveWorktreeIdentity } from "../../src/runtime/isolation/WorktreeIdentity.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";

/** Probe: does this process still hold the runtime's session event writer? */
function sessionWriter(runtime: EngineeringRuntime): () => boolean {
  const eventsDir = runtime.runtimeBinding?.eventsDir;
  if (!eventsDir) throw new Error("runtime has no durable namespace");
  const sessionId = RuntimeSession.current().sessionId;
  return () => SessionEventStore.isOpen(eventsDir, sessionId);
}

describe("runtime session writer", () => {
  it("keeps a shared runtime writer lock until the final runtime closes", async () => {
    const root = await mkdtemp(join(tmpdir(), "pie-runtime-ownership-"));
    const workDir = join(root, ".pi-eng");
    const first = await EngineeringRuntime.open({
      cwd: root,
      workDir,
      worker: new FakeWorkerExecutor({}),
    });
    const second = await EngineeringRuntime.open({
      cwd: root,
      workDir,
      worker: new FakeWorkerExecutor({}),
    });

    const writer = sessionWriter(first);
    await first.close();
    assert.equal(writer(), true, "the shared session writer outlives the first close");
    await second.close();
    assert.equal(writer(), false, "the final close releases the session writer");
  });

  it("accounts for every concurrent open of the single-flight runtime", async () => {
    const root = await mkdtemp(join(tmpdir(), "pie-runtime-concurrent-ownership-"));
    const workDir = join(root, ".pi-eng");
    const [first, second] = await Promise.all([
      EngineeringRuntime.open({
        cwd: root,
        workDir,
        worker: new FakeWorkerExecutor({}),
      }),
      EngineeringRuntime.open({
        cwd: root,
        workDir,
        worker: new FakeWorkerExecutor({}),
      }),
    ]);
    assert.strictEqual(first, second);

    const writer = sessionWriter(first);
    await first.close();
    assert.equal(writer(), true, "every concurrent open holds a reference");
    await second.close();
    assert.equal(writer(), false);
  });

  it("rolls back the writer reference when runtime initialization fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "pie-runtime-failed-open-"));
    const workDir = join(root, ".pi-eng");
    await assert.rejects(
      () =>
        EngineeringRuntime.open({
          cwd: root,
          workDir,
          worker: new FakeWorkerExecutor({}),
          blackhole: { config: { memoryWorkerConcurrency: 0 } },
        }),
      /memoryWorkerConcurrency/,
    );

    const sessionId = RuntimeSession.current().sessionId;
    const binding = resolveRuntimeBinding({ identity: await resolveWorktreeIdentity(root), workDir, sessionId });
    assert.equal(SessionEventStore.isOpen(binding.eventsDir!, sessionId), false, "no writer reference leaks");
  });
});
