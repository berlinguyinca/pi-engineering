/** Goal mode types (docs/specs/2026-12-24-goal-mode-design.md). */

export type GoalState = "active" | "paused" | "met" | "impossible" | "cleared";

export type PauseReason =
  | "operator"
  | "interrupted"
  | "no_progress"
  | "max_turns"
  | "max_tokens"
  | "evaluator_error"
  | "inference_error"
  | "owned_elsewhere"
  /** The goal file was edited by something other than goal mode. */
  | "changed_outside";

export interface GoalCheckResult {
  command: string;
  exit_code: number;
  artifact_uri: string;
}

/** The durable record, one per session, at `<repoRoot>/.pi-eng/goals/<session-id>.json`. */
export interface GoalRecord {
  schema_version: 1;
  goal_id: string;
  session_id: string;
  condition: string;
  /** Shell commands from the operator's own `/goal` command, never from a model. */
  checks: string[];
  state: GoalState;
  pause_reason?: PauseReason;
  /** Only when `state` is "met": commands proved it, or a model judged it. */
  proof?: "verified" | "judged";
  max_turns?: number;
  max_tokens?: number;
  turns: number;
  /** `null` until a provider reports usage; never 0 for "unknown". */
  tokens: number | null;
  no_progress_turns: number;
  /** Tree, failing checks and verdict of the last evaluated turn. */
  progress_key?: string;
  evaluator_errors: number;
  last_reason?: string;
  last_checks: GoalCheckResult[];
  /** The Pi process that may continue this goal; empty when released (see store.ts). */
  owner_instance: string;
  /** Keyed digest of the other fields, so an edit of the file is noticed (see store.ts). */
  seal: string;
  created_at: string;
  updated_at: string;
}

/** A check's result with the redacted tail of its output, for the evaluator and the continuation. */
export interface CheckObservation extends GoalCheckResult {
  tail: string;
}

export type Verdict = "met" | "not_met" | "impossible";

export type Evaluation = { ok: true; verdict: Verdict; reason: string } | { ok: false; error: string };
