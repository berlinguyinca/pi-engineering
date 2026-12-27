/**
 * Missions are retired: a session can read the ones an earlier version left, and nothing it does can start, resume,
 * change or add one.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import extension from "../../extensions/index.ts";
import { MissionStore } from "../../src/orchestration/missionStore.ts";
import { MissionObservability } from "../../src/orchestration/observability/MissionObservability.ts";
import { JsonlEventStore } from "../../src/platform/eventstore/jsonl.ts";
import { MissionsRetiredError, assertWritable, refuseWrites } from "../../src/platform/eventstore/readOnly.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";
import { oldMission, writeOldMissions } from "../support/oldMissions.ts";

const exec = promisify(execFile);
type Handler = (event: unknown, ctx: unknown) => unknown;
type Command = { handler: (args: string, ctx: unknown) => Promise<void> | void };

async function repo(): Promise<string> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-eng-missions-read-only-")));
  await exec("git", ["init", "-q"], { cwd: root });
  await exec("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "init"], {
    cwd: root,
  });
  return root;
}

/** Every line of a namespace's mission history, by file. */
function history(eventsDir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(eventsDir).map((name) => [name, readFileSync(join(eventsDir, name), "utf8")]));
}

test("a refused backend rejects every way of appending and still reads", async () => {
  const raw = JsonlEventStore.inMemory();
  const seed = MissionStore.open(raw);
  const old = oldMission(seed, "/repo", "kept");
  await seed.flush();
  const count = raw.all().length;
  const backend = refuseWrites(raw);
  const event = raw.all()[0]!;
  await assert.rejects(async () => backend.append(event), MissionsRetiredError);
  await assert.rejects(async () => backend.appendAll([event]), MissionsRetiredError);
  assert.throws(() => assertWritable(backend), MissionsRetiredError);
  assert.doesNotThrow(() => assertWritable(raw));

  const store = MissionStore.open(backend);
  assert.equal(store.getMission(old.mission_id)?.title, "kept");
  assert.throws(() => oldMission(store, "/repo", "new"), /Missions are retired/);
  assert.throws(() => store.transitionMission(old.mission_id, "CANCELED"), /Missions are retired/);
  const observability = MissionObservability.open({ backend, store });
  assert.throws(() => observability.missionCreated(old.mission_id, "x"), /Missions are retired/);
  assert.equal(raw.all().length, count, "nothing was appended");
});

test("a session reads old missions through its commands and writes nothing to their history", async () => {
  const root = await repo();
  const commands = new Map<string, Command>();
  const handlers = new Map<string, Handler[]>();
  const notices: Array<{ text: string; level: string }> = [];
  const ctx = {
    cwd: root,
    mode: "tui",
    signal: undefined,
    model: undefined,
    modelRegistry: undefined,
    getContextUsage: () => undefined,
    isIdle: () => true,
    ui: {
      notify: (text: string, level: string) => notices.push({ text, level }),
      custom: () => ({ close: () => {} }),
      setFooter: () => {},
      onTerminalInput: () => () => {},
    },
  };
  const say = async (command: string, args = "") => {
    notices.length = 0;
    await commands.get(command)!.handler(args, ctx);
    return notices.map((notice) => notice.text).join("\n");
  };
  try {
    const mission = await writeOldMissions(root, (store) => {
      const created = oldMission(store, root, "half finished");
      for (const status of ["CLASSIFYING", "PLANNING", "READY", "EXECUTING"] as const)
        store.transitionMission(created.mission_id, status);
      return created;
    });
    const id = mission.mission_id;
    (extension as unknown as (api: unknown) => void)({
      on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
      registerCommand: (name: string, options: Command) => commands.set(name, options),
      registerTool: () => {},
      registerShortcut: () => {},
      registerFlag: () => {},
      getFlag: () => undefined,
      registerMessageRenderer: () => {},
      registerMarkdownTransformer: () => {},
      registerEntryRenderer: () => {},
      registerProvider: () => {},
      setModel: async () => true,
      events: { on: () => {}, emit: () => {} },
    });
    const status = await say("mission-status");
    assert.match(status, /read only, none is running/);
    assert.match(status, new RegExp(`${id} \\[EXECUTING\\]`));

    const runtime = await EngineeringRuntime.open({ cwd: root, worker: new FakeWorkerExecutor({}) });
    const eventsDir = runtime.runtimeBinding!.eventsDir!;
    const before = history(eventsDir);
    assert.ok(Object.values(before).join("").includes(id), "the old mission was imported");

    const why = await say("mission", `why ${id}`);
    assert.match(why, new RegExp(`Mission ${id} \\[EXECUTING\\] half finished`));
    assert.match(why, /missions can only be read now/);
    assert.doesNotMatch(why, /\/mission (resume|cancel)/, "no advice that no longer works");
    assert.match(await say("work"), /half finished/);

    for (const args of [
      "Add a health endpoint",
      `resume ${id}`,
      `resume ${id} --model auto`,
      `cancel ${id}`,
      `pause ${id}`,
      `scope ${id} writable: src`,
      "--mode local do it",
      "why",
      "inspect a b c",
      "",
    ]) {
      assert.match(await say("mission", args), /Missions are retired.*\/engineer/, args);
    }
    assert.match(await say("mission", "resume PW-12"), /\/execute PW-12/);

    assert.throws(() => oldMission(runtime.missionStore!, root, "new"), /Missions are retired/);
    await runtime.close();
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    assert.deepEqual(history(eventsDir), before, "mission history is untouched");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
