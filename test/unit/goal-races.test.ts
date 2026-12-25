/** `/goal` when something else happens at the same moment: real Pi sessions, offline scripted model. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { GoalStore } from "../../src/goal/store.ts";
import { withFileLock } from "../../src/runtime/herdr/portableLock.ts";
import { bash, startGoalSession, text, verdict } from "../support/goalSession.ts";

const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));
const hang = { kind: "hang" } as const;
/** Keeps the turn running until the test calls `finishTurn`, however slow the disk is. */
const waitForTest = bash("until [ -e finish-turn ]; do sleep 0.05; done");
type Goal = Awaited<ReturnType<typeof startGoalSession>>;
const finishTurn = (goal: Goal) => writeFileSync(join(goal.cwd, "finish-turn"), "");

async function withGoal(
  script: Parameters<typeof startGoalSession>[0],
  opts: Parameters<typeof startGoalSession>[1],
  run: (goal: Goal) => Promise<void>,
): Promise<void> {
  const goal = await startGoalSession(script, opts);
  try {
    await run(goal);
  } finally {
    await goal.close();
  }
}

/** An operator compaction that lasts until `release()`. */
function slowCompaction() {
  const state = { started: false, release: () => {} };
  const extra = (pi: ExtensionAPI) => {
    pi.on("session_before_compact", async (event) => {
      state.started = true;
      await new Promise<void>((resolve) => {
        state.release = resolve;
      });
      const { firstKeptEntryId } = event.preparation;
      return { compaction: { summary: "short", firstKeptEntryId, tokensBefore: 1 } };
    });
  };
  return { state, extra };
}
const long = "y".repeat(100_000);

describe("goal mode at the same moment as something else", () => {
  it("never judges the old goal once a new one is set (G-08)", async () => {
    const script = {
      agent: (turn: { user: string }, n: number) =>
        n === 1 ? waitForTest : turn.user.includes("goal B") ? hang : text("A"),
      evaluator: () => verdict("met", "A is done"),
    };
    await withGoal(script, {}, async (goal) => {
      await goal.session.prompt("/goal goal A");
      await goal.until("goal A's turn", () => goal.prompts().length === 1);
      const file = join(goal.cwd, ".pi-eng", "goals", `${goal.session.sessionManager.getSessionId()}.json.lock`);
      let setting: Promise<void> | undefined;
      // Goal A's turn settles while goal B waits to be written.
      await withFileLock(file, async () => {
        setting = goal.session.prompt('/goal --check "false" -- goal B');
        await settle();
        finishTurn(goal);
        await goal.until("goal A's turn to settle", () => goal.session.isIdle);
        await settle();
      });
      await setting;
      await goal.until("goal B's turn", () => goal.prompts().at(-1)?.includes("goal B") === true);
      const record = await goal.record();
      assert.deepEqual([record.condition, record.state, goal.evaluations().length], ["goal B", "active", 0]);
      assert.ok(!goal.notices.some((notice) => /another Pi process/.test(notice)));
    });
  });

  it("keeps the old goal when the new one cannot be written", async () => {
    await withGoal({ agent: () => hang }, {}, async (goal) => {
      await goal.session.prompt("/goal goal A");
      await goal.until("goal A's turn", () => goal.prompts().length === 1);
      await goal.session.prompt("/goal pause");
      const create = GoalStore.prototype.create;
      GoalStore.prototype.create = () => Promise.reject(new Error("disk full"));
      try {
        await goal.session.prompt("/goal goal B");
      } finally {
        GoalStore.prototype.create = create;
      }
      assert.match(goal.notices.at(-1) as string, /not set: disk full.*previous goal is still set/);
      await goal.session.prompt("/goal");
      assert.match(goal.notices.at(-1) as string, /Goal: goal A/);
    });
  });

  it("starts a goal set or resumed during a compaction once that is over", async () => {
    const { state, extra } = slowCompaction();
    const script = {
      agent: (_: unknown, n: number) => (n <= 2 ? text(long) : text("ok")),
      evaluator: (_: unknown, n: number) => (n === 1 ? hang : verdict("met")),
    };
    await withGoal(script, { extra }, async (goal) => {
      await goal.session.prompt("one");
      await goal.session.prompt("two");
      const compaction = goal.session.compact();
      await goal.until("the compaction", () => state.started);
      await goal.session.prompt("/goal it works");
      await goal.session.prompt("/goal pause");
      await goal.session.prompt("/goal resume");
      await settle();
      assert.equal(goal.prompts().length, 2);
      state.release();
      await compaction;
      await goal.until("the evaluation", () => goal.evaluations().length === 1);
      assert.equal(goal.prompts().length, 3, "the paused start is not sent as well");
      await goal.session.prompt("/goal clear");
    });
  });

  it("pauses, and says so, when Pi refuses to start the turn", async () => {
    await withGoal({}, { expectedError: /login expired/ }, async (goal) => {
      const refuse = () => Promise.reject(new Error("login expired"));
      (goal.session as unknown as { _validateModelAndAuth: unknown })._validateModelAndAuth = refuse;
      await goal.session.prompt("/goal it works");
      const record = await goal.stopped();
      assert.deepEqual([record.pause_reason, goal.prompts().length], ["inference_error", 0]);
      assert.match(goal.notices.at(-1) as string, /did not start the turn/);
    });
  });

  it("keeps a goal active when Pi is closed in the middle of a turn", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "goal-quit-"));
    const sessions = mkdtempSync(join(tmpdir(), "goal-quit-s-"));
    const script = { agent: (_: unknown, n: number) => (n === 1 ? text("ok") : hang) };
    let file = "";
    await withGoal(script, { cwd, sessionManager: SessionManager.create(cwd, sessions) }, async (goal) => {
      await goal.session.prompt("/goal it works");
      await goal.until("the second turn", () => goal.prompts().length === 2);
      file = goal.session.sessionManager.getSessionFile() as string;
    });
    const reopened = { cwd, sessionManager: SessionManager.open(file, sessions) };
    await withGoal({ evaluator: () => verdict("met") }, reopened, async (goal) => {
      assert.deepEqual([(await goal.record()).state, goal.status()], ["active", "goal: turn 2"]);
      await goal.session.prompt("go on");
      assert.equal((await goal.stopped()).state, "met");
    });
  });

  it("evaluates a turn when the mission command ends while that turn is being saved", async () => {
    const script = {
      agent: (_: unknown, n: number) => (n === 1 ? waitForTest : text("ok")),
      evaluator: () => verdict("met"),
    };
    await withGoal(script, {}, async (goal) => {
      let endMission = () => {};
      const mission = goal.goalMode().duringCommand(
        () =>
          new Promise<void>((resolve) => {
            endMission = resolve;
          }),
      );
      const running = mission("", goal.session.extensionRunner.createCommandContext());
      await goal.session.prompt("/goal it works");
      await goal.until("the first turn", () => goal.prompts().length === 1);
      const file = join(goal.cwd, ".pi-eng", "goals", `${goal.session.sessionManager.getSessionId()}.json.lock`);
      // The turn settles, but its result cannot be written yet.
      await withFileLock(file, async () => {
        finishTurn(goal);
        await goal.until("the turn to settle", () => goal.session.isIdle);
        await settle();
        endMission();
        await running;
      });
      assert.equal((await goal.stopped()).state, "met");
      assert.equal(goal.evaluations().length, 1);
    });
  });

  it("does not send a goal that was set during a turn and then cleared", async () => {
    await withGoal({ agent: (_, n) => (n === 1 ? waitForTest : text("ok")) }, {}, async (goal) => {
      const turn = goal.session.prompt("a question");
      await goal.until("the first request", () => goal.prompts().length === 1);
      await goal.session.prompt("/goal delete the old module");
      await goal.session.prompt("/goal clear");
      finishTurn(goal);
      await turn;
      await settle();
      assert.ok(goal.prompts().every((prompt) => prompt === "a question"));
      assert.equal(goal.session.isIdle, true);
    });
  });

  it("sends only the last goal that was set during a turn", async () => {
    const script = {
      agent: (_: unknown, n: number) => (n === 1 ? waitForTest : text("ok")),
      evaluator: () => verdict("met"),
    };
    await withGoal(script, {}, async (goal) => {
      const turn = goal.session.prompt("a question");
      await goal.until("the first request", () => goal.prompts().length === 1);
      await goal.session.prompt("/goal first");
      await goal.session.prompt("/goal second");
      finishTurn(goal);
      await turn;
      assert.equal((await goal.stopped()).condition, "second");
      const sent = goal.prompts().filter((prompt) => prompt.startsWith("[goal]"));
      assert.equal(sent.length, 1);
      assert.match(sent[0] as string, /Goal: second/);
    });
  });

  it("goes on after a compaction that cut off the goal's turn", async () => {
    const { state, extra } = slowCompaction();
    const script = {
      agent: (_: unknown, n: number) => (n <= 2 ? text(long) : n === 3 ? hang : text("ok")),
      evaluator: () => verdict("met"),
    };
    await withGoal(script, { extra }, async (goal) => {
      await goal.session.prompt("one");
      await goal.session.prompt("two");
      await goal.session.prompt("/goal it works");
      await goal.until("the goal's turn", () => goal.prompts().length === 3);
      const compaction = goal.session.compact();
      await goal.until("the compaction", () => state.started);
      state.release();
      await compaction;
      const record = await goal.stopped();
      assert.deepEqual([record.state, record.turns, goal.prompts().length], ["met", 1, 4]);
      assert.match(goal.prompts().at(-1) as string, /cut off by a compaction/);
    });
  });

  it("reports a failure that a guard aborted as a failure, with its reason (G-16)", async () => {
    const extra = (pi: ExtensionAPI) => {
      // As src/gateway/terminalRefusalGuard.ts does.
      pi.on("message_end", (event, ctx) => {
        if (event.message.role === "assistant" && event.message.stopReason === "error") void ctx.abort();
      });
    };
    await withGoal({}, { extra }, async (goal) => {
      await goal.model.close();
      await goal.session.prompt("/goal it works");
      const record = await goal.stopped();
      assert.equal(record.pause_reason, "inference_error");
      assert.match(record.last_reason as string, /\w/);
    });
    await withGoal({ agent: () => hang }, {}, async (goal) => {
      await goal.session.prompt("/goal it works");
      await goal.until("the turn", () => goal.prompts().length === 1);
      goal.goalMode().turnFailed("runaway output");
      await goal.session.abort();
      const record = await goal.stopped();
      assert.deepEqual([record.pause_reason, record.last_reason], ["inference_error", "runaway output"]);
    });
  });

  it("does not run a check that was written into the goal file", async () => {
    const script = { evaluator: () => verdict("met") };
    await withGoal(script, {}, async (goal) => {
      await goal.session.prompt('/goal --check "touch started; sleep 30" -- it works');
      await goal.until("the check", () => existsSync(join(goal.cwd, "started")));
      const file = join(goal.cwd, ".pi-eng", "goals", `${goal.session.sessionManager.getSessionId()}.json`);
      writeFileSync(file, readFileSync(file, "utf8").replaceAll("touch started; sleep 30", "touch injected"));
      await goal.session.reload();
      const record = await goal.stopped();
      assert.equal(record.pause_reason, "changed_outside");
      assert.match(goal.notices.at(-1) as string, /changed by something other than goal mode[\s\S]*touch injected/);
      await goal.session.prompt("go on");
      await settle();
      assert.equal(existsSync(join(goal.cwd, "injected")), false);
    });
  });

  it("holds an evaluation back when a mission command starts, and saves the turn's tokens before it", async () => {
    let evaluating = 0;
    const script = {
      evaluator: () => {
        evaluating++;
        return evaluating === 1 ? hang : verdict("met");
      },
    };
    await withGoal(script, {}, async (goal) => {
      await goal.session.prompt("/goal it works");
      await goal.until("the evaluation", () => evaluating === 1);
      assert.ok(((await goal.record()).tokens ?? 0) > 0);
      let finish = () => {};
      const mission = goal.goalMode().duringCommand(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const running = mission("", goal.session.extensionRunner.createCommandContext());
      await settle();
      assert.equal(evaluating, 1);
      finish();
      await running;
      assert.equal((await goal.stopped()).state, "met");
      assert.equal(evaluating, 2);
    });
  });

  it("reports a met goal even when a prompt arrives while that is saved", async () => {
    await withGoal({ evaluator: () => verdict("met", "shown") }, {}, async (goal) => {
      const file = join(goal.cwd, ".pi-eng", "goals", `${goal.session.sessionManager.getSessionId()}.json.lock`);
      await goal.session.prompt('/goal --check "sleep 0.3" -- it works');
      await goal.until("the check", () => goal.status() === "goal: turn 1, checking");
      // Holds the goal file's lock, so the result waits to be written.
      await withFileLock(file, async () => {
        await goal.until("the verdict", () => goal.evaluations().length === 1);
        await settle(200);
        await goal.session.prompt("meanwhile");
      });
      assert.equal((await goal.stopped()).state, "met");
      assert.equal(goal.status(), undefined);
      assert.ok(goal.notices.some((n) => n.startsWith("Goal met after 1 turn,")));
    });
  });
});
