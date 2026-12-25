/** A goal across reloads, restarts, forks, crashes and two processes, in real Pi sessions. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { startGoalSession, text, verdict } from "../support/goalSession.ts";

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

function project(): { cwd: string; sessions: string } {
  const root = mkdtempSync(join(tmpdir(), "goal-durable-"));
  const dirs = { cwd: join(root, "project"), sessions: join(root, "sessions") };
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  return dirs;
}

describe("goal durability", () => {
  it("restores the goal with its counters on resume, and waits for the operator (G-10, G-11)", async () => {
    const { cwd, sessions } = project();
    const first = await startGoalSession(
      { agent: (_turn, n) => (n < 3 ? text("ok") : { kind: "hang" }) },
      { cwd, sessionManager: SessionManager.create(cwd, sessions) },
    );
    await first.session.prompt("/goal --max-turns 3 -- it works");
    await first.until("the third turn", () => first.prompts().length === 3);
    const before = await first.record();
    const file = first.session.sessionManager.getSessionFile() as string;
    await first.close();

    const second = await startGoalSession({}, { cwd, sessionManager: SessionManager.open(file, sessions) });
    try {
      const restored = await second.record();
      assert.deepEqual([restored.goal_id, restored.turns, restored.state], [before.goal_id, 3, "active"]);
      assert.ok(second.notices.some((n) => /^Goal restored at turn 3: it works/.test(n)));
      assert.equal(second.status(), "goal: turn 3");
      await settle();
      assert.equal(second.prompts().length, 0, "a resumed session does not start by itself");
      await second.session.prompt("go on");
      const capped = await second.stopped();
      assert.deepEqual([capped.pause_reason, capped.turns, second.prompts().length], ["max_turns", 3, 1]);
      assert.ok((capped.tokens ?? 0) > (before.tokens ?? 0), "tokens go on from the stored total");
    } finally {
      await second.close();
    }
  });

  it("finishes a stored goal before print mode returns from an ordinary prompt", async (t) => {
    t.mock.method(console, "error", () => {});
    const { cwd, sessions } = project();
    const first = await startGoalSession(
      { agent: (_turn, n) => (n === 1 ? text("ok") : { kind: "hang" }) },
      { cwd, sessionManager: SessionManager.create(cwd, sessions) },
    );
    await first.session.prompt("/goal it works");
    await first.until("the second turn", () => first.prompts().length === 2);
    const file = first.session.sessionManager.getSessionFile() as string;
    await first.close();
    const second = await startGoalSession(
      { evaluator: (_turn, n) => verdict(n < 2 ? "not_met" : "met") },
      { mode: "print", cwd, sessionManager: SessionManager.open(file, sessions) },
    );
    try {
      await second.session.prompt("go on");
      assert.deepEqual([(await second.record()).state, second.prompts().length], ["met", 2]);
    } finally {
      await second.close();
    }
  });

  it("goes on after a reload that came before the goal's first turn", async () => {
    const goal = await startGoalSession({ evaluator: () => verdict("met") }, { expectedError: /not now/ });
    try {
      const session = goal.session as unknown as { _validateModelAndAuth?: unknown };
      session._validateModelAndAuth = () => Promise.reject(new Error("not now"));
      await goal.session.prompt("/goal it works");
      await settle();
      delete session._validateModelAndAuth;
      assert.equal(goal.prompts().length, 0);
      await goal.session.reload();
      assert.equal((await goal.stopped()).state, "met");
    } finally {
      await goal.close();
    }
  });

  it("gives a forked session no goal (G-13)", async () => {
    const { cwd, sessions } = project();
    const parent = await startGoalSession(
      { evaluator: () => ({ kind: "hang" }) },
      { cwd, sessionManager: SessionManager.create(cwd, sessions) },
    );
    await parent.session.prompt("/goal it works");
    await parent.until("the evaluation", () => parent.evaluations().length === 1);
    const file = parent.session.sessionManager.getSessionFile() as string;
    const fork = await startGoalSession({}, { cwd, sessionManager: SessionManager.forkFrom(file, cwd, sessions) });
    try {
      assert.notEqual(fork.session.sessionManager.getSessionId(), parent.session.sessionManager.getSessionId());
      await fork.session.prompt("/goal");
      assert.match(fork.notices.at(-1) as string, /^No goal is set/);
      await fork.session.prompt("hello");
      await settle();
      assert.deepEqual([fork.prompts().length, fork.evaluations().length], [1, 0]);
    } finally {
      await fork.close();
      await parent.close();
    }
  });

  it("restarts an evaluation that a hot reload cut off, once (G-11)", async () => {
    let answer = false;
    const script = {
      evaluator: (_turn: unknown, n: number) =>
        answer ? verdict(n < 4 ? "not_met" : "met", `step ${n}`) : ({ kind: "hang" } as const),
    };
    const goal = await startGoalSession(script);
    try {
      await goal.session.prompt("/goal it works");
      await goal.until("the evaluation", () => goal.evaluations().length === 1);
      const { goal_id } = await goal.record();
      await goal.session.reload();
      await goal.until("the evaluation after the reload", () => goal.evaluations().length === 2);
      answer = true;
      await goal.session.reload();
      const record = await goal.stopped();
      assert.deepEqual([record.goal_id, record.state, record.turns], [goal_id, "met", 2]);
      assert.deepEqual([goal.evaluations().length, goal.prompts().length], [4, 2], "one evaluation and one turn each");
      for (const event of ["agent_settled", "agent_before_settle"])
        assert.equal(handlers(goal, event), 1, `one ${event} listener after two reloads`);
    } finally {
      await goal.close();
    }
  });

  it("does not evaluate after a reload of an idle session", async () => {
    const goal = await startGoalSession({ agent: () => ({ kind: "hang" }) });
    try {
      await goal.session.prompt("/goal it works");
      await goal.until("the first turn", () => goal.prompts().length === 1);
      await goal.session.abort();
      await goal.stopped();
      await goal.session.reload();
      await settle();
      assert.deepEqual([(await goal.record()).state, goal.evaluations().length], ["paused", 0]);
      assert.equal(goal.status(), "goal: paused (interrupted)");
    } finally {
      await goal.close();
    }
  });

  it("leaves a goal to the process that runs it, and takes over once that is killed (G-12)", async () => {
    const { cwd, sessions } = project();
    const script = fileURLToPath(new URL("../support/goalProcess.ts", import.meta.url));
    const owner = spawn(process.execPath, [script, cwd, sessions], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(owner, "exit");
    try {
      const [line] = (await once(owner.stdout, "data")) as [Buffer];
      const sessionManager = SessionManager.open(line.toString().trim(), sessions);
      const goal = await startGoalSession({ evaluator: () => verdict("met") }, { cwd, sessionManager });
      try {
        const stored = JSON.stringify(await goal.record());
        assert.equal(goal.status(), "goal: paused (owned_elsewhere)");
        await goal.session.prompt("hello");
        for (const command of ["resume", "pause", "clear", "another goal"])
          await goal.session.prompt(`/goal ${command}`);
        await settle();
        assert.deepEqual([goal.prompts(), goal.evaluations().length], [["hello"], 0]);
        assert.equal(JSON.stringify(await goal.record()), stored, "nothing is written while the owner lives");

        owner.kill("SIGKILL");
        await exited;
        await goal.session.prompt("are you there?");
        const record = await goal.stopped();
        assert.deepEqual([record.state, record.turns, record.condition], ["met", 1, "it works"]);
        assert.equal(goal.status(), undefined);
      } finally {
        await goal.close();
      }
    } finally {
      owner.kill("SIGKILL");
      await exited;
    }
  });

  it("leaves a goal file of a newer version alone and runs without a goal", async () => {
    const { cwd } = project();
    const sessionManager = SessionManager.inMemory(cwd);
    const file = join(cwd, ".pi-eng", "goals", `${sessionManager.getSessionId()}.json`);
    mkdirSync(join(cwd, ".pi-eng", "goals"), { recursive: true });
    writeFileSync(file, '{"schema_version":2}');
    const goal = await startGoalSession({}, { cwd, sessionManager });
    try {
      assert.ok(goal.notices.some((n) => /left alone.*schema version 2/.test(n)));
      await goal.session.prompt("/goal it works");
      await settle();
      assert.match(goal.notices.at(-1) as string, /not set/);
      assert.equal(goal.prompts().length, 0);
      assert.equal(readFileSync(file, "utf8"), '{"schema_version":2}');
      assert.ok(existsSync(file));
    } finally {
      await goal.close();
    }
  });
});

function handlers(goal: Awaited<ReturnType<typeof startGoalSession>>, event: string): number {
  const runner = goal.session.extensionRunner as unknown as { extensions: { handlers: Map<string, unknown[]> }[] };
  return runner.extensions.reduce((n, extension) => n + (extension.handlers.get(event)?.length ?? 0), 0);
}
