import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type SettleFacts,
  type TurnObservation,
  addTokens,
  applyTurn,
  continuationMessage,
  newGoal,
  onSettled,
  pauseGoal,
  resumeGoal,
  startMessage,
} from "../../src/goal/decide.ts";
import type { GoalRecord } from "../../src/goal/types.ts";

const goal = (over: Partial<GoalRecord> = {}): GoalRecord => ({
  ...newGoal({ goalId: "g", sessionId: "s", owner: "o", condition: "it works", checks: [], now: "2026-01-01" }),
  ...over,
});
const settled: SettleFacts = {
  aborted: false,
  outcome: "completed",
  failed: false,
  evaluating: false,
  queuedInput: false,
  missionRunning: false,
};
const pass = { command: "npm test", exit_code: 0, artifact_uri: "a", tail: "ok" };
const fail = { command: "npm test", exit_code: 1, artifact_uri: "a", tail: "1 failing" };
const turn = (over: Partial<TurnObservation> = {}): TurnObservation => ({
  checks: [],
  evaluation: { ok: true, verdict: "not_met", reason: "tests are missing" },
  tree: "t",
  newToolCall: false,
  ...over,
});

describe("goal: a settled run", () => {
  it("evaluates only an active goal", () => {
    assert.deepEqual(onSettled(goal(), settled), { do: "evaluate" });
    assert.deepEqual(onSettled(undefined, settled), { do: "nothing" });
    for (const state of ["paused", "met", "impossible", "cleared"] as const)
      assert.deepEqual(onSettled(goal({ state }), { ...settled, aborted: true }), { do: "nothing" });
  });

  it("pauses on Esc even though Pi reports no outcome for an aborted run (G-06)", () => {
    const interrupted = { do: "pause", reason: "interrupted" };
    assert.deepEqual(onSettled(goal(), { ...settled, aborted: true, outcome: undefined }), interrupted);
    assert.deepEqual(onSettled(goal(), { ...settled, outcome: "aborted" }), interrupted);
    assert.deepEqual(onSettled(goal(), { ...settled, aborted: true, queuedInput: true }), interrupted);
  });

  it("pauses when inference failed for good (G-16)", () => {
    for (const outcome of ["error", undefined] as const)
      assert.deepEqual(onSettled(goal(), { ...settled, outcome }), { do: "pause", reason: "inference_error" });
  });

  it("tells a failure that a guard aborted from Esc", () => {
    const failed = { ...settled, aborted: true, outcome: undefined, failed: true };
    assert.deepEqual(onSettled(goal(), failed), { do: "pause", reason: "inference_error" });
    assert.deepEqual(onSettled(goal(), { ...settled, failed: true }), { do: "evaluate" }, "a recovered failure");
  });

  it("waits for queued input, a running evaluation and a running mission (G-07)", () => {
    for (const wait of ["queuedInput", "evaluating", "missionRunning"])
      assert.deepEqual(onSettled(goal(), { ...settled, [wait]: true }), { do: "nothing" });
  });
});

describe("goal: an evaluated turn", () => {
  it("continues an unmet goal with the reason", () => {
    const { record, action } = applyTurn(goal(), turn());
    assert.deepEqual(action, { do: "continue", reason: "tests are missing" });
    assert.equal(record.turns, 2);
    assert.equal(record.state, "active");
  });

  it("lets a failing check decide, whatever the evaluation says (G-02)", () => {
    const claimed = { ok: true, verdict: "met", reason: "all done" } as const;
    const { record, action } = applyTurn(goal(), turn({ checks: [pass, fail], evaluation: claimed }));
    assert.equal(record.state, "active");
    assert.ok(action.do === "continue" && /exit code 1\.\n1 failing/.test(action.reason));
    assert.deepEqual(
      record.last_checks.map((c) => c.exit_code),
      [0, 1],
    );
    assert.ok(!JSON.stringify(record).includes("1 failing"), "check output is not stored in the record");
  });

  it("bounds the check output it repeats", () => {
    const noisy = { ...fail, tail: "x".repeat(50_000) };
    const { action } = applyTurn(goal(), turn({ checks: [noisy, noisy] }));
    assert.ok(action.do === "continue" && action.reason.length < 9000);
  });

  it("calls a met goal verified only when commands proved it (G-03)", () => {
    const evaluation = { ok: true, verdict: "met", reason: "done" } as const;
    const verified = applyTurn(goal(), turn({ checks: [pass], evaluation }));
    assert.deepEqual([verified.record.state, verified.record.proof], ["met", "verified"]);
    const judged = applyTurn(goal(), turn({ evaluation }));
    assert.deepEqual([judged.record.state, judged.record.proof], ["met", "judged"]);
    assert.deepEqual(judged.action, { do: "finish" });
  });

  it("needs a stated blocker for impossible", () => {
    const say = (reason: string) =>
      applyTurn(goal(), turn({ evaluation: { ok: true, verdict: "impossible", reason } })).record.state;
    assert.equal(say("the API was removed"), "impossible");
    assert.equal(say("  "), "active");
  });

  it("continues after one evaluator error and pauses at the second in a row (G-04)", () => {
    const evaluation = { ok: false, error: "timeout" } as const;
    const first = applyTurn(goal(), turn({ evaluation }));
    assert.equal(first.action.do, "continue");
    const second = applyTurn(first.record, turn({ evaluation }));
    assert.deepEqual(second.action, { do: "pause", reason: "evaluator_error" });
    const between = applyTurn(first.record, turn());
    assert.equal(applyTurn(between.record, turn({ evaluation })).action.do, "continue");
    assert.equal(applyTurn(goal(), turn({ evaluation: undefined })).record.state, "active");
  });

  it("pauses after three turns without progress; progress resets the count (G-09)", () => {
    let current = applyTurn(goal(), turn()).record;
    const step = (over: Partial<TurnObservation> = {}) => {
      const result = applyTurn(current, turn(over));
      current = result.record;
      return result.action;
    };
    assert.equal(step().do, "continue");
    assert.equal(step().do, "continue");
    assert.equal(step({ newToolCall: true }).do, "continue");
    assert.equal(current.no_progress_turns, 0);
    step();
    step();
    step({ tree: "changed" });
    assert.equal(current.no_progress_turns, 0);
    step({ tree: "changed" });
    step({ tree: "changed" });
    assert.deepEqual(step({ tree: "changed" }), { do: "pause", reason: "no_progress" });
    const checks = (command: string) => ({ tree: "changed", checks: [{ ...fail, command }] });
    const other = applyTurn(applyTurn(goal(), turn(checks("a"))).record, turn(checks("b")));
    assert.equal(other.record.no_progress_turns, 0, "a different set of failing checks is progress");
  });

  it("enforces the caps, and keeps them over a resume (G-10)", () => {
    const turns = applyTurn(goal({ max_turns: 2, turns: 2 }), turn());
    assert.deepEqual(turns.action, { do: "pause", reason: "max_turns" });
    assert.equal(resumeGoal(turns.record).ok, false);
    const spent = addTokens(addTokens(goal({ max_tokens: 100 }), 60), 40);
    const tokens = applyTurn(spent, turn());
    assert.deepEqual(tokens.action, { do: "pause", reason: "max_tokens" });
    assert.equal(resumeGoal(tokens.record).ok, false);
  });

  it("does not count unknown usage as zero", () => {
    assert.equal(addTokens(goal(), null).tokens, null);
    assert.equal(addTokens(goal({ tokens: 5 }), null).tokens, 5);
    assert.equal(applyTurn(goal({ max_tokens: 1 }), turn()).action.do, "continue");
  });

  it("resumes with fresh counters, and never a finished goal", () => {
    const resumed = resumeGoal(pauseGoal(goal({ no_progress_turns: 3, evaluator_errors: 2 }), "no_progress"));
    assert.ok(resumed.ok);
    assert.deepEqual(
      [resumed.record.state, resumed.record.no_progress_turns, resumed.record.evaluator_errors, resumed.record.turns],
      ["active", 0, 0, 2],
    );
    assert.equal(resumed.record.pause_reason, undefined);
    assert.equal(resumeGoal(goal({ state: "met" })).ok, false);
  });

  it("restates the goal in every message it sends", () => {
    const record = goal({ checks: ["npm test"], turns: 4 });
    assert.match(startMessage(record), /^\[goal\] [\s\S]*Goal: it works[\s\S]*- npm test/);
    assert.match(
      continuationMessage(record, "a test"),
      /^\[goal\] Not finished \(turn 4\)\.\nGoal: it works\nStill missing: a test/,
    );
  });
});
