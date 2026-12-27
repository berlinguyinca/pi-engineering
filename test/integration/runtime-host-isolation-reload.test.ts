/**
 * Runtime isolation through a REAL Host reload (zero-config spec §32 with the
 * live self-update Host): the real package, loaded by Pi's own extension
 * loader from the Host entry, reloaded with `/engineering reload`.
 *
 * A Host reload imports the runtime from a fresh snapshot directory (a second
 * module graph in the same process) and replays session_shutdown/session_start
 * into the old/new generation. Through that, the logical session must keep its
 * id, its registry generation (no false stale registration), the leases it
 * holds, and its single event writer. The commands every merged feature adds
 * are forwarded by the Host exactly once and keep routing after the reload.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { RuntimeSession } from "../../src/runtime/isolation/RuntimeSession.ts";
import { runtimeStatus } from "../../src/runtime/isolation/status.ts";
import { makeGitRepo } from "../support/childSessions.ts";
import { startPiSession } from "../support/piSession.ts";

const repoRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const hostEntry = join(repoRoot, "src/runtime/host/extension.ts");

const ENV_KEYS = [
  "HOME",
  "PI_ENGINEERING_HOME",
  "PI_ENGINEERING_STATE_DIR",
  "PI_ENGINEERING_CONTROL_DIR",
  "PI_SELF_UPDATE",
  "PI_PANEL_AUTO_OPEN",
  "PI_PANEL_NARRATOR",
  "PI_ENGINEERING_UPDATE_CHECK",
] as const;
const saved: Record<string, string | undefined> = {};
let root = "";

before(() => {
  root = mkdtempSync(join(tmpdir(), "rt-host-isolation-"));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  // Nothing under the operator's real home, install root or state dir.
  process.env.HOME = join(root, "home");
  process.env.PI_ENGINEERING_HOME = join(root, "install");
  process.env.PI_ENGINEERING_STATE_DIR = join(root, "state");
  process.env.PI_ENGINEERING_CONTROL_DIR = join(root, "control");
  process.env.PI_SELF_UPDATE = "0";
  process.env.PI_PANEL_AUTO_OPEN = "0";
  process.env.PI_PANEL_NARRATOR = "0";
  process.env.PI_ENGINEERING_UPDATE_CHECK = "0";
});

after(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

const MERGED_COMMANDS = [
  // live self-update Host
  "engineering",
  // runtime isolation
  "pi-engineering",
  // planner/worker execution
  "engineering-mode",
  "engineering-status",
  "engineering-plan",
  "engineering-workers",
  // existing feature commands
  "mission",
  "engineer",
];

test("a Host reload keeps the session id, registry generation, and leases; merged commands forward once", async () => {
  const repo = await makeGitRepo(join(root, "repo"));
  const pi = await startPiSession({ extensionPaths: [hostEntry], cwd: repo });
  try {
    const commands = pi.piCommands();
    for (const name of MERGED_COMMANDS) {
      assert.equal(commands.filter((c) => c === name).length, 1, `/${name} registered exactly once`);
    }

    // The generation opens its runtime for the repository and registers the session.
    await pi.run("/pi-engineering status");
    const session = RuntimeSession.current();
    const before = runtimeStatus({ session });
    assert.ok(session.generationId, "the session is registered");
    assert.equal(before.eventWriter, "session-local");
    assert.ok(before.worktreeId, "bound to the repository worktree");
    const sessionId = session.sessionId;
    const registryGeneration = session.generationId;

    // The session holds a registry lease of its own.
    const probe = "test:host-reload-probe";
    const acquired = session.registry()!.leases.acquire(probe, session.leaseOwner());
    assert.ok(acquired.ok, "the session takes a registry lease");
    const leaseGeneration = acquired.lease.generationId;

    // A forwarded planner/worker command writes repository state before the reload.
    await pi.run("/engineering-mode single");

    await pi.run("/engineering reload");
    await pi.run("/pi-engineering status");

    const afterSession = RuntimeSession.current();
    assert.equal(afterSession.sessionId, sessionId, "session identity survives the Host reload");
    assert.equal(afterSession.generationId, registryGeneration, "no re-registration, no false stale generation");
    const live = afterSession.registry()?.list() ?? [];
    assert.deepEqual(
      live.map((record) => record.sessionId),
      [sessionId],
      "exactly one live session row for this process",
    );
    assert.equal(afterSession.heartbeat(), true, "the session keeps heartbeating after the reload");
    const leases = afterSession.registry()!.leases;
    const kept = leases.get(probe);
    assert.equal(kept?.sessionId, sessionId, "the session's lease was neither released nor reaped");
    assert.equal(kept?.generationId, leaseGeneration, "and not fenced: same lease generation");
    const reentrant = leases.acquire(probe, afterSession.leaseOwner());
    assert.ok(reentrant.ok && reentrant.reentrant, "the session still owns it after the reload");
    assert.equal(reentrant.ok && reentrant.lease.generationId, leaseGeneration);
    // Forwarded commands route to the new generation, which reads the same state.
    const afterCommands = pi.piCommands();
    assert.equal(afterCommands.length, new Set(afterCommands).size, "no duplicated command registrations");
    const storedMode = () =>
      (JSON.parse(readFileSync(join(repo, ".pi-eng", "planner-worker", "mode.json"), "utf8")) as { mode?: string })
        .mode;
    assert.equal(storedMode(), "single", "state written by the old generation is intact");
    await pi.run("/engineering-mode planner-worker");
    assert.equal(storedMode(), "planner-worker", "the forwarded command reached the new generation");
    const events = readFileSync(join(root, "install", "telemetry", "runtime-events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { event: string });
    assert.equal(events.filter((e) => e.event === "runtime.reload.completed").length, 1, "the reload completed");
  } finally {
    await pi.close();
  }
});
