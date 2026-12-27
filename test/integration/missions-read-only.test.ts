/**
 * Missions are retired: a session can read the ones an earlier version left, and nothing it does can start, resume,
 * change or add one.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import extension from "../../extensions/index.ts";
import { OldMissions } from "../../src/missions/OldMissions.ts";
import { JsonlEventStore } from "../../src/platform/eventstore/jsonl.ts";
import { MissionsRetiredError, assertWritable, refuseWrites } from "../../src/platform/eventstore/readOnly.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";
import { OldMissionLog, oldMission, writeOldMissions } from "../support/oldMissions.ts";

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
  const log = new OldMissionLog();
  const old = oldMission(log, "/repo", "kept");
  await raw.appendAll(log.events);
  const count = raw.all().length;
  const backend = refuseWrites(raw);
  const event = raw.all()[0]!;
  await assert.rejects(async () => backend.append(event), MissionsRetiredError);
  await assert.rejects(async () => backend.appendAll([event]), MissionsRetiredError);
  assert.throws(() => assertWritable(backend), MissionsRetiredError);
  assert.doesNotThrow(() => assertWritable(raw));

  assert.equal(OldMissions.fromEvents(backend.all()).getMission(old.mission_id)?.title, "kept");
  assert.equal(raw.all().length, count, "nothing was appended");
});

test("a session has no mission command, shows old missions in /work and /summary, and writes nothing to their history", async () => {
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
    const mission = await writeOldMissions(root, (log) => {
      const created = oldMission(log, root, "half finished");
      for (const status of ["CLASSIFYING", "PLANNING", "READY", "EXECUTING"] as const)
        log.status(created.mission_id, status);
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
    assert.equal(commands.has("mission"), false);
    assert.equal(commands.has("mission-status"), false);

    const runtime = await EngineeringRuntime.open({ cwd: root, worker: new FakeWorkerExecutor({}) });
    const eventsDir = runtime.runtimeBinding!.eventsDir!;
    const before = history(eventsDir);
    assert.ok(Object.values(before).join("").includes(id), "the old mission was imported");

    assert.match(await say("work"), /half finished/);
    assert.match(await say("summary"), /half finished/);
    assert.doesNotMatch(await say("engineering-status"), new RegExp(id), "no mission line in the status");

    assert.equal(runtime.missionStore?.getMission(id)?.status, "EXECUTING");
    await runtime.close();
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    assert.deepEqual(history(eventsDir), before, "mission history is untouched");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("old missions' folders do not limit or break the tools of a live session, and a missing one is not mentioned", async (t) => {
  const root = await repo();
  const warn = t.mock.method(console, "warn", () => {});
  try {
    await writeFile(join(root, "needle.txt"), "findMeHere\n");
    await exec("git", ["add", "."], { cwd: root });
    // Two missions worked on this repository, a third on one that has been deleted since.
    const gone = join(root, "..", "pi-eng-deleted-repository");
    const missions = await writeOldMissions(root, (log) =>
      [root, root, gone].map((canonicalRoot) => {
        const { mission_id: missionId } = oldMission(log, root, "old");
        const repositories = [{ repoId: `repo-${canonicalRoot}`, canonicalRoot, writableDomains: ["**"] }];
        log.event("workspace.authorized", { manifest: { missionId, generation: 1, hash: "h", repositories } });
        return missionId;
      }),
    );
    const runtime = await EngineeringRuntime.open({ cwd: root, worker: new FakeWorkerExecutor({}) });
    try {
      for (const id of missions) assert.ok(runtime.missionStore?.getWorkspaceManifest(id), "the manifest was read");
      const search = runtime.coreTools.find((tool) => tool.name === "repo_search")!;
      const result = await search.execute("call", { query: "findMeHere" }, undefined, undefined, {
        cwd: root,
      } as never);
      assert.match(JSON.stringify(result.content), /needle\.txt/);
      const printed = warn.mock.calls.map((call) => String(call.arguments[0])).join("\n");
      assert.doesNotMatch(printed, /MSN-/);
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
