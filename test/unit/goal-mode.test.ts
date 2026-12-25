/** `/goal` in a real Pi session with an offline scripted model. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bash, startGoalSession, text, verdict } from "../support/goalSession.ts";

type Args = Parameters<typeof startGoalSession>;

async function withGoal(
  script: Args[0],
  opts: Args[1],
  run: (goal: Awaited<ReturnType<typeof startGoalSession>>) => Promise<void>,
): Promise<void> {
  const goal = await startGoalSession(script, opts);
  try {
    await run(goal);
  } finally {
    await goal.close();
  }
}
const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));
const continuations = (prompts: string[]) => prompts.filter((prompt) => prompt.startsWith("[goal] Not finished"));

describe("goal mode", () => {
  it("continues once per settle until the evaluator says met, and calls that judged (G-01, G-03)", async () => {
    const script = {
      evaluator: (_: unknown, n: number) => (n < 3 ? verdict("not_met", `step ${n}`) : verdict("met", "all shown")),
    };
    await withGoal(script, {}, async (goal) => {
      await goal.session.prompt("/goal it works");
      const record = await goal.stopped();
      assert.deepEqual([record.state, record.proof, record.turns], ["met", "judged", 3]);
      const prompts = goal.prompts();
      assert.equal(prompts.length, 3);
      assert.match(prompts[0] as string, /^\[goal\] Work until[\s\S]*Goal: it works/);
      assert.match(prompts[2] as string, /Still missing: step 2/);
      assert.ok(goal.notices.some((n) => /as judged by a model; no check proved it/.test(n)));
      assert.equal(goal.status(), undefined);
      assert.ok((record.tokens ?? 0) > 1000, "the agent's and the evaluator's tokens are counted");
      await settle();
      assert.equal(goal.prompts().length, 3, "a met goal starts nothing more");
    });
  });

  it("never asks a model while a check fails, then reports verified (G-02, G-03)", async () => {
    const script = {
      agent: (turn: { user: string; toolResults: string[] }) =>
        turn.user.includes("Not finished") && turn.toolResults.length === 0
          ? bash("touch done.txt")
          : text("Everything is done, the goal is met."),
      evaluator: () => verdict("met", "the file exists"),
    };
    await withGoal(script, {}, async (goal) => {
      await goal.session.prompt('/goal --check "echo looking; test -f done.txt" --check "true" -- done.txt exists');
      const record = await goal.stopped();
      assert.deepEqual([record.state, record.proof, record.turns], ["met", "verified", 2]);
      assert.equal(goal.evaluations().length, 1, "only the turn whose checks passed was judged");
      assert.match(goal.prompts().at(-1) as string, /failed with exit code 1\.[\s\S]*looking/);
      assert.ok(goal.notices.some((n) => /verified by its checks/.test(n)));
    });
  });

  it("pauses on Esc and starts nothing until /goal resume (G-06)", async () => {
    const script = {
      agent: (_: unknown, n: number) => (n === 1 ? ({ kind: "hang" } as const) : text("ok")),
      evaluator: () => verdict("met"),
    };
    await withGoal(script, {}, async (goal) => {
      await goal.session.prompt("/goal it works");
      await goal.until("the first request", () => goal.prompts().length === 1);
      await goal.session.abort();
      const paused = await goal.stopped();
      assert.deepEqual([paused.state, paused.pause_reason], ["paused", "interrupted"]);
      assert.equal(goal.status(), "goal: paused (interrupted)");
      await goal.session.prompt("a question in between");
      await settle();
      assert.equal(goal.prompts().length, 2);
      assert.equal(goal.evaluations().length, 0);
      await goal.session.prompt("/goal resume");
      assert.equal((await goal.stopped()).state, "met");
    });
  });

  it("lets an operator prompt interrupt a running check, and evaluates after that turn (G-07, G-15)", async () => {
    await withGoal({ evaluator: () => verdict("met") }, {}, async (goal) => {
      await goal.session.prompt('/goal --check "echo x >> runs; test -f skip || sleep 30" -- it works');
      await goal.until("the check to start", () => existsSync(join(goal.cwd, "runs")));
      writeFileSync(join(goal.cwd, "skip"), "");
      const started = Date.now();
      await goal.session.prompt("OPERATOR");
      const record = await goal.stopped();
      assert.ok(Date.now() - started < 10_000, "the 30 s check was stopped");
      assert.equal(record.state, "met");
      assert.deepEqual(continuations(goal.prompts()), []);
      assert.equal(goal.prompts().at(-1), "OPERATOR");
      assert.equal(readFileSync(join(goal.cwd, "runs"), "utf8"), "x\nx\n");
    });
  });

  it("discards an evaluation when the goal is cleared, paused or replaced meanwhile (G-08)", async () => {
    let evaluated = 0;
    const script = {
      evaluator: (turn: { user: string }) => {
        evaluated++;
        return turn.user.includes("second goal") ? verdict("met", "second") : ({ kind: "hang" } as const);
      },
    };
    await withGoal(script, {}, async (goal) => {
      await goal.session.prompt("/goal first goal");
      await goal.until("the first evaluation", () => evaluated === 1);
      await goal.session.prompt("/goal pause");
      assert.equal((await goal.stopped()).pause_reason, "operator");
      await goal.session.prompt("/goal resume");
      await goal.until("the second evaluation", () => evaluated === 2);
      await goal.session.prompt("/goal clear");
      assert.equal((await goal.stopped()).state, "cleared");
      await goal.session.prompt("/goal first goal again");
      await goal.until("the third evaluation", () => evaluated === 3);
      await goal.session.prompt("/goal second goal");
      const record = await goal.stopped();
      assert.deepEqual([record.condition, record.state, record.last_reason], ["second goal", "met", "second"]);
      assert.ok(goal.notices.some((n) => n.startsWith("Goal replaced")));
    });
  });

  it("pauses when turns stop making progress, and on a turn limit that a resume cannot lift (G-09, G-10)", async () => {
    await withGoal({}, { config: { noProgressTurns: 2 } }, async (goal) => {
      await goal.session.prompt("/goal it works");
      const stuck = await goal.stopped();
      assert.deepEqual([stuck.pause_reason, stuck.turns], ["no_progress", 3]);
      await goal.session.prompt("/goal --max-turns 2 -- it works");
      const capped = await goal.stopped();
      assert.deepEqual([capped.pause_reason, capped.turns], ["max_turns", 2]);
      const before = goal.prompts().length;
      await goal.session.prompt("/goal resume");
      await settle();
      assert.equal(goal.prompts().length, before);
      assert.ok(goal.notices.some((n) => /not resumed: the limit of 2 turns/.test(n)));
    });
  });

  it("never treats a broken evaluator as met (G-04)", async () => {
    await withGoal({ evaluator: () => text("Yes, the goal is met!") }, {}, async (goal) => {
      await goal.session.prompt("/goal it works");
      const record = await goal.stopped();
      assert.deepEqual([record.state, record.pause_reason], ["paused", "evaluator_error"]);
      assert.equal(goal.evaluations().length, 4);
    });
    await withGoal({}, { config: { evaluatorModel: "no/such" } }, async (goal) => {
      await goal.session.prompt("/goal it works");
      assert.match((await goal.stopped()).last_reason as string, /no\/such is not available/);
    });
  });

  it("continues after a compaction at turn_end, and restates the goal (G-14)", async () => {
    let compactions = 0;
    const script = { evaluator: (_: unknown, n: number) => verdict(n < 2 ? "not_met" : "met") };
    // The way src/compaction/autoTune.ts compacts: an entry supplied at the turn boundary.
    const extra = (pi: ExtensionAPI) => {
      pi.on("session_compact", () => {
        compactions++;
      });
      pi.on("turn_end", (event, ctx) => {
        const kept = ctx.sessionManager.getBranch().at(-1)?.id;
        if (compactions > 0 || !kept) return undefined;
        const draft = { type: "compaction", summary: "SUMMARY", firstKeptEntryId: kept, tokensBefore: 1 };
        return { entries: [...(event.entries ?? []), draft] } as never;
      });
    };
    await withGoal(script, { extra }, async (goal) => {
      await goal.session.prompt("/goal it works");
      assert.equal((await goal.stopped()).state, "met");
      assert.equal(goal.session.sessionManager.getBranch().filter((e) => e.type === "compaction").length >= 1, true);
      assert.equal(continuations(goal.prompts()).length, 1);
      const last = goal.model.bodies.filter((body) => body.includes("Not finished")).at(-1) as string;
      assert.ok(last.includes("SUMMARY") && last.includes("Goal: it works"));
    });
  });

  it("leaves a turn that recovery resumes alone, and pauses on one it gives up on (G-16)", async () => {
    let resumed = false;
    const extra = (pi: ExtensionAPI) => {
      pi.on("agent_before_settle", () => {
        if (resumed) return undefined;
        resumed = true;
        const message = { customType: "recovery", content: "go on", display: false };
        return { entries: [{ type: "custom_message", ...message }], continue: true } as never;
      });
    };
    await withGoal({ evaluator: () => verdict("met") }, { extra }, async (goal) => {
      await goal.session.prompt("/goal it works");
      assert.equal((await goal.stopped()).state, "met");
      assert.deepEqual([goal.prompts().length, goal.evaluations().length], [2, 1]);
      await goal.model.close();
      await goal.session.prompt("/goal it works again");
      const failed = await goal.stopped();
      assert.deepEqual([failed.state, failed.pause_reason], ["paused", "inference_error"]);
    });
  });

  it("waits for a compaction the operator starts during the evaluation", async () => {
    let compacting = false;
    let release = () => {};
    const script = {
      agent: () => text("y".repeat(100_000)),
      evaluator: (_: unknown, n: number) => verdict(n < 2 ? "not_met" : "met"),
    };
    const extra = (pi: ExtensionAPI) => {
      pi.on("session_before_compact", async (event) => {
        compacting = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        const { firstKeptEntryId } = event.preparation;
        return { compaction: { summary: "short", firstKeptEntryId, tokensBefore: 1 } };
      });
    };
    await withGoal(script, { extra }, async (goal) => {
      await goal.session.prompt("one");
      await goal.session.prompt("two");
      await goal.session.prompt('/goal --check "sleep 0.5" -- it works');
      await goal.until("the check to run", () => goal.status() === "goal: turn 1, checking");
      const compaction = goal.session.compact();
      await goal.until("the evaluation", () => compacting && goal.evaluations().length === 1);
      await settle();
      assert.equal(continuations(goal.prompts()).length, 0);
      release();
      await compaction;
      assert.equal((await goal.stopped()).state, "met");
      assert.equal(continuations(goal.prompts()).length, 1);
    });
  });

  it("waits for a mission command and evaluates when it ends", async () => {
    await withGoal({ evaluator: () => verdict("met") }, {}, async (goal) => {
      let finish = () => {};
      const mission = goal.goalMode().duringCommand(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      const running = mission("", goal.session.extensionRunner.createCommandContext());
      await goal.session.prompt("/goal it works");
      await goal.until("the first turn", () => goal.prompts().length === 1);
      await settle();
      assert.equal(goal.evaluations().length, 0);
      finish();
      await running;
      assert.equal((await goal.stopped()).state, "met");
    });
  });

  it("finishes the goal before print mode returns, and says so on stderr", async (t) => {
    const script = { evaluator: (_: unknown, n: number) => verdict(n < 2 ? "not_met" : "met") };
    const stderr = t.mock.method(console, "error", () => {});
    await withGoal(script, { mode: "print" }, async (goal) => {
      await goal.session.prompt("/goal it works");
      assert.match(String(stderr.mock.calls.at(-1)?.arguments[0]), /^\[goal\] Goal met after 2 turns/);
      assert.equal((await goal.record()).state, "met");
      assert.equal(goal.prompts().length, 2);
    });
  });

  it("does nothing without a goal, and rejects bad input without a change (G-17)", async () => {
    await withGoal({}, {}, async (goal) => {
      await goal.session.prompt("hello");
      await settle();
      assert.deepEqual([goal.prompts().length, goal.evaluations().length, goal.status()], [1, 0, undefined]);
      assert.equal(existsSync(join(goal.cwd, ".pi-eng")), false);
      await goal.session.prompt("/goal --max-turns 0 -- x");
      assert.match(goal.notices.at(-1) as string, /positive integer/);
      await goal.session.prompt("/goal");
      assert.match(goal.notices.at(-1) as string, /^No goal is set/);
      assert.equal(existsSync(join(goal.cwd, ".pi-eng")), false);
    });
  });
});
