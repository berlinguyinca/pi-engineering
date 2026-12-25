/** Goal mode decisions: a record plus what was observed in, the next record plus an action out. Pure. */
import { fnv1a64 } from "../aps/fingerprint.ts";
import type { CheckObservation, Evaluation, GoalRecord, PauseReason, Verdict } from "./types.ts";

export const DEFAULT_NO_PROGRESS_TURNS = 3;
export const MAX_REASON_CHARS = 500;
/** Check output repeated to the session in one continuation, shared by the failing checks. */
export const MAX_FAILURE_CHARS = 8000;

/** Starts every message goal mode sends, so other handlers can tell it from operator input. */
export const GOAL_PREFIX = "[goal]";

const GENERIC_REASON = "The last turn could not be evaluated. Check what is left and show evidence for it.";

export interface NewGoal {
  goalId: string;
  sessionId: string;
  owner: string;
  condition: string;
  checks: string[];
  maxTurns?: number;
  maxTokens?: number;
  now: string;
}

/** A new goal. Setting it starts the first turn, so `turns` begins at 1. */
export function newGoal(input: NewGoal): GoalRecord {
  return {
    schema_version: 1,
    goal_id: input.goalId,
    session_id: input.sessionId,
    condition: input.condition,
    checks: input.checks,
    state: "active",
    ...(input.maxTurns !== undefined ? { max_turns: input.maxTurns } : {}),
    ...(input.maxTokens !== undefined ? { max_tokens: input.maxTokens } : {}),
    turns: 1,
    tokens: null,
    no_progress_turns: 0,
    evaluator_errors: 0,
    last_checks: [],
    owner_instance: input.owner,
    seal: "",
    created_at: input.now,
    updated_at: input.now,
  };
}

export function pauseGoal(record: GoalRecord, reason: PauseReason): GoalRecord {
  return { ...record, state: "paused", pause_reason: reason };
}

/** Add reported usage. Unknown usage leaves the total as it is. */
export function addTokens(record: GoalRecord, tokens: number | null): GoalRecord {
  return tokens === null ? record : { ...record, tokens: (record.tokens ?? 0) + tokens };
}

export interface SettleFacts {
  /** `agent_settled.aborted`: Pi skips `agent_before_settle` when the run is aborted. */
  aborted: boolean;
  /** The outcome `agent_before_settle` recorded for this run; undefined when it never fired. */
  outcome: "completed" | "aborted" | "error" | undefined;
  /** The run failed; a guard may then have aborted it to prevent a retry. */
  failed: boolean;
  evaluating: boolean;
  queuedInput: boolean;
  missionRunning: boolean;
}

export type SettleStep = { do: "nothing" } | { do: "pause"; reason: PauseReason } | { do: "evaluate" };

/** What a settled run means for the goal, before any check runs. */
export function onSettled(record: GoalRecord | undefined, facts: SettleFacts): SettleStep {
  if (record?.state !== "active") return { do: "nothing" };
  if (facts.failed && (facts.aborted || facts.outcome !== "completed"))
    return { do: "pause", reason: "inference_error" };
  if (facts.aborted || facts.outcome === "aborted") return { do: "pause", reason: "interrupted" };
  if (facts.evaluating || facts.queuedInput) return { do: "nothing" };
  // Not aborted and no outcome: the run threw before it reached the settle boundary.
  if (facts.outcome !== "completed") return { do: "pause", reason: "inference_error" };
  if (facts.missionRunning) return { do: "nothing" };
  return { do: "evaluate" };
}

export const failingChecks = (checks: readonly CheckObservation[]): CheckObservation[] =>
  checks.filter((check) => check.exit_code !== 0);

export interface TurnObservation {
  checks: CheckObservation[];
  /** Absent when a check failed: a failing check is never put to a model. */
  evaluation?: Evaluation;
  /** Fingerprint of the working tree; undefined when there is no repository to compare. */
  tree: string | undefined;
  /** The turn made a tool call this goal had not made before. */
  newToolCall: boolean;
}

export type GoalAction = { do: "continue"; reason: string } | { do: "finish" } | { do: "pause"; reason: PauseReason };

/** Apply one evaluated turn. */
export function applyTurn(
  record: GoalRecord,
  turn: TurnObservation,
  noProgressTurns: number = DEFAULT_NO_PROGRESS_TURNS,
): { record: GoalRecord; action: GoalAction } {
  const next: GoalRecord = {
    ...record,
    last_checks: turn.checks.map(({ command, exit_code, artifact_uri }) => ({ command, exit_code, artifact_uri })),
  };
  const failing = failingChecks(turn.checks);
  let verdict: Verdict | "error" = "not_met";
  let reason: string;
  if (failing.length > 0) {
    // Whatever an evaluation says, a failing check decides.
    const share = Math.floor(MAX_FAILURE_CHARS / failing.length);
    reason = failing
      .map((check) =>
        `\`${check.command}\` failed with exit code ${check.exit_code}.\n${check.tail.slice(-share)}`.trim(),
      )
      .join("\n\n");
    next.last_reason = `failing: ${failing.map((check) => check.command).join(", ")}`.slice(0, MAX_REASON_CHARS);
  } else if (!turn.evaluation?.ok) {
    verdict = "error";
    reason = GENERIC_REASON;
    next.evaluator_errors = record.evaluator_errors + 1;
    next.last_reason = `evaluator error: ${turn.evaluation?.error ?? "no evaluation"}`.slice(0, MAX_REASON_CHARS);
  } else {
    reason = turn.evaluation.reason.trim().slice(0, MAX_REASON_CHARS);
    verdict = turn.evaluation.verdict;
    // "Impossible" needs a stated blocker.
    if (verdict === "impossible" && reason === "") verdict = "not_met";
    next.evaluator_errors = 0;
    next.last_reason = reason;
  }

  if (verdict === "met") {
    next.state = "met";
    next.proof = turn.checks.length > 0 ? "verified" : "judged";
    return { record: next, action: { do: "finish" } };
  }
  if (verdict === "impossible") {
    next.state = "impossible";
    return { record: next, action: { do: "finish" } };
  }

  const key = fnv1a64(JSON.stringify([turn.tree ?? null, failing.map((check) => check.command), verdict]));
  const progress = turn.newToolCall || record.progress_key !== key;
  next.progress_key = key;
  next.no_progress_turns = progress ? 0 : record.no_progress_turns + 1;

  const stop = (why: PauseReason) => ({
    record: pauseGoal(next, why),
    action: { do: "pause", reason: why } as const,
  });
  if (next.evaluator_errors >= 2) return stop("evaluator_error");
  if (next.max_turns !== undefined && next.turns >= next.max_turns) return stop("max_turns");
  if (next.max_tokens !== undefined && next.tokens !== null && next.tokens >= next.max_tokens)
    return stop("max_tokens");
  if (next.no_progress_turns >= noProgressTurns) return stop("no_progress");
  next.turns = record.turns + 1;
  return { record: next, action: { do: "continue", reason: reason || GENERIC_REASON } };
}

/** `/goal resume`. A cap holds across a resume, so a goal stopped by one needs a new goal. */
export function resumeGoal(record: GoalRecord): { ok: true; record: GoalRecord } | { ok: false; error: string } {
  if (record.state !== "active" && record.state !== "paused")
    return { ok: false, error: `the goal is ${record.state}` };
  if (record.max_turns !== undefined && record.turns >= record.max_turns)
    return { ok: false, error: `the limit of ${record.max_turns} turns is reached; set a new goal with a higher one` };
  if (record.max_tokens !== undefined && record.tokens !== null && record.tokens >= record.max_tokens)
    return {
      ok: false,
      error: `the limit of ${record.max_tokens} tokens is reached; set a new goal with a higher one`,
    };
  const { pause_reason: _reason, ...rest } = record;
  return {
    ok: true,
    record: { ...rest, state: "active", turns: record.turns + 1, no_progress_turns: 0, evaluator_errors: 0 },
  };
}

export function startMessage(record: GoalRecord): string {
  return [
    `${GOAL_PREFIX} Work until this goal is met.`,
    `Goal: ${record.condition}`,
    ...(record.checks.length > 0
      ? ["These commands are run after each turn and must all pass:", ...record.checks.map((check) => `- ${check}`)]
      : []),
    "Show the evidence for what you complete. If it cannot be achieved, state the specific blocker.",
  ].join("\n");
}

export function continuationMessage(record: GoalRecord, reason: string): string {
  return [
    `${GOAL_PREFIX} Not finished (turn ${record.turns}).`,
    `Goal: ${record.condition}`,
    `Still missing: ${reason}`,
    "Continue working toward the goal. Show the evidence for what you complete.",
    "If it cannot be achieved, state the specific blocker.",
  ].join("\n");
}
