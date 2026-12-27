import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";
import { oldMission, writeOldMissions } from "../support/oldMissions.ts";

const execFileAsync = promisify(execFile);

test("concurrent opens for one repository share a single live runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-single-flight-"));
  const nested = join(root, "src");
  try {
    await mkdir(nested);
    await execFileAsync("git", ["init", "-q"], { cwd: root });
    await execFileAsync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init"],
      {
        cwd: root,
      },
    );
    const mission = await writeOldMissions(root, (store) => oldMission(store, root, "single flight"));
    const [fromRoot, fromNested] = await Promise.all([
      EngineeringRuntime.open({ cwd: root, worker: new FakeWorkerExecutor({}) }),
      EngineeringRuntime.open({ cwd: nested, worker: new FakeWorkerExecutor({}) }),
    ]);

    assert.strictEqual(fromNested, fromRoot, "same-root callers must not receive split in-memory mission views");
    assert.equal(fromNested.missionStore!.getMission(mission.mission_id)?.title, "single flight");
    await fromRoot.close();
    await fromNested.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sequential opens for one repository keep sharing the live mission view", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-sequential-open-"));
  const nested = join(root, "src");
  try {
    await mkdir(nested);
    await execFileAsync("git", ["init", "-q"], { cwd: root });
    await execFileAsync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init"],
      { cwd: root },
    );
    const mission = await writeOldMissions(root, (store) => oldMission(store, root, "sequential view"));
    const fromRoot = await EngineeringRuntime.open({ cwd: root, worker: new FakeWorkerExecutor({}) });
    const fromNested = await EngineeringRuntime.open({ cwd: nested, worker: new FakeWorkerExecutor({}) });

    assert.notStrictEqual(fromNested, fromRoot, "later opens must refresh dynamic runtime configuration");
    assert.strictEqual(fromNested.missionStore, fromRoot.missionStore, "later opens must reuse the live mission state");
    assert.equal(fromNested.missionStore!.getMission(mission.mission_id)?.title, "sequential view");
    await fromRoot.close();
    await fromNested.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("close waits for the model inventory that is still being written", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-close-inventory-"));
  try {
    let finishWrite: () => void = () => undefined;
    const write = new Promise<void>((done) => {
      finishWrite = done;
    });
    const roleRouter = { route: async () => undefined, registry: { flush: () => write } };
    const runtime = await EngineeringRuntime.open({ cwd: root, worker: new FakeWorkerExecutor({}), roleRouter });
    let closed = false;
    const closing = runtime.close().then(() => {
      closed = true;
    });
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(closed, false, "close returned while the write was pending");
    finishWrite();
    await closing;
    assert.equal(closed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
