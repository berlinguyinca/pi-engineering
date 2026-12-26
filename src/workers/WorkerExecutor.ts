import type { DriftWatch } from "../aps/workerActivity.ts";
import type { WorkerResult, WorkerRole, WorkerUsage } from "../core/types.ts";
import type { CheckpointProgressClaim } from "./checkpointProgressTool.ts";
import type { ContextBudget } from "./contextBudget.ts";

/** Verified checkpoint a replacement worker continues from. */
export interface CheckpointRecoveryContext {
  recoveryDecisionId: string;
  expectedReplacementFingerprint: string;
  originalTaskId: string;
  originalExecutionId: string;
  supersessionId: string;
  missionId: string;
  repoId: string;
  missionGeneration: number;
  candidateGeneration: number;
  fencingToken: number;
  resumptionGeneration: number;
  checkpointId: string;
  candidateSha: string;
  sourceBranch: string;
  sourceWorktree: string;
  committedPaths: readonly string[];
  formerlyDirtyPaths: readonly string[];
  completedDeliverables: readonly string[];
  artifactRefs: readonly string[];
  artifactHashes: readonly string[];
}

/** Bounded, operator-safe live state from a worker session. */
export interface WorkerActivity {
  kind: "state" | "tool" | "heartbeat" | "execution" | "checkpoint";
  summary: string;
  phase?: "started" | "completed" | "failed" | "canceled";
  stage?: "agent" | "process" | "review" | "integration" | "validation" | "research";
  toolName?: string;
  /** Normalized, redacted file target for known file tools; never edit contents. */
  toolTarget?: string;
  /** Fixed recognized command label, never the raw command or its arguments. */
  toolCommand?: string;
  /** Opaque signature of tool + arguments, stable within this runtime process. */
  invocationSignature?: string;
  /** Redacted, terminal-safe tail of actual tool output (at most 1000 characters). */
  outputPreview?: string;
  /**
   * For a bash tool event: the build tool the command invokes, as a fixed
   * label (src/workers/buildActivity.ts BUILD_TOOLS). Never any part of the
   * command. On the completed/failed event, `elapsedMs` is the command's
   * wall-clock time.
   */
  buildTool?: import("./buildActivity.ts").BuildTool;
  meaningfulProgress: boolean;
  elapsedMs?: number;
  lastActivityMs?: number;
  claims?: CheckpointProgressClaim[];
  /** Live context size of the worker's session (summary CONTEXT_USAGE_SUMMARY). Numbers and a model id only. */
  context?: { tokens: number; window: number; model: string };
  /** The inference failure class that ended the run, when it was provider quota exhaustion (QUOTA_EXHAUSTED_SUMMARY). */
  inferenceFailure?: "quota";
}

/** A delegated task for a fresh-context worker (INV-002, §12). */
/** A worker attempt ended at an inference boundary because the operator chose another model. */
export const MODEL_SUPERSEDED = "model_superseded";

export interface WorkerRequest {
  role: WorkerRole;
  task: string;
  /** Additional verified context lines (context firewall, §17). */
  context?: string;
  /** Tool allowlist (role-specific tool schemas, §8.3). */
  tools: string[];
  /** Working directory (candidate worktree or repo root). */
  cwd: string;
  /**
   * Operator-declared scope/artifact contract for this request. When present and
   * `PI_TASK_DRIFT_SIGNALS` is affirmatively set, the activity adapter watches the
   * session's actions against it and records drift signals (detect-only).
   */
  driftWatch?: DriftWatch;
  /**
   * Inactivity guard in ms for standalone runs (no owner `signal`): the session
   * is aborted only after this long with no session event at all. It is not a
   * total-duration budget.
   */
  timeoutMs?: number;
  /**
   * Mission workers: wait for inference capacity with no elapsed cap (the
   * interactive turn keeps its horizon). Only cancellation ends the wait.
   */
  unboundedInferenceWait?: boolean;
  /** Hard context-token budget; the session is aborted once exceeded (spec §10.6). */
  maxContextTokens?: number;
  /** Set by the executor: how `maxContextTokens` was derived from the routed model. */
  contextBudget?: ContextBudget;
  /** Opening user message for the fresh session (defaults to the generic kickoff). */
  kickoff?: string;
  /**
   * Explicit model selection produced by the capability router. When absent the
   * executor falls back to its construction-time model.
   */
  modelOverride?: { provider: string; id: string };
  /**
   * The operator pinned `modelOverride` (Pi `/model`): capacity exhaustion on
   * it is waited out — however long — instead of handed back to the mission.
   */
  operatorPinned?: boolean;
  /**
   * True once the operator chose a different model for this mission. Checked
   * at inference boundaries only (between requests, e.g. while held for
   * capacity), never mid-stream; the attempt then ends with
   * `model_superseded` so the mission re-dispatches on the new choice.
   */
  modelSuperseded?: () => boolean;
  /** Replace the role prompt entirely (specialist roles own their prompts). */
  systemPromptOverride?: string;
  /** Image attachments for vision-capable roles. */
  images?: WorkerImage[];
  /**
   * Which terminating tool the session must call. `review_result` carries a
   * structured review verdict.
   */
  resultTool?: "worker_result" | "review_result";
  /** Mission this session belongs to; keys the persisted transcript. */
  missionId?: string;
  /** Run this worker session belongs to (observability ids), when known. */
  runId?: string;
  /** Work item the session is scoped to (observability ids), if any. */
  workItemId?: string | null;
  /** Stable session identity (observability ids); generated when omitted. */
  sessionId?: string;
  /**
   * True only when `cwd` is a worktree the broker allocated for this worker.
   * Gates the commit-discipline instruction: a worker running in the user's
   * own checkout (any fallback path) must never be told to commit there.
   */
  isolatedWorktree?: boolean;
  /** Allocation identity supplied by the broker independently of the session cwd. */
  assignedWorktree?: { path: string; repositoryRoot: string; branch?: string };
  /** Store-verified immutable checkpoint context for a fresh recovery worker. */
  recovery?: Readonly<CheckpointRecoveryContext>;
  /**
   * Replace the built-in `read`/`edit` with the line-numbered `read` and the
   * whitespace-tolerant `edit` (mission workers; see tolerantFileTools.ts).
   */
  tolerantFileTools?: boolean;
  /** Broker-declared deliverables eligible for candidate-bound checkpoint progress. */
  deliverables?: readonly string[];
  /**
   * The commit the worker's worktree started from. With a mutating role it
   * arms the worker_result no-change guard (a `completed` report needs commits
   * past this base or a dirty tree).
   */
  baseRef?: string;
  /**
   * An opt-in wall-clock budget for this execution (limits.max_task_wall_clock_ms
   * or a task's execution_budget_ms). At ~75% of it the worker gets one wrap-up
   * turn. Absent: no wrap-up is injected.
   */
  wallClock?: { startedAt: number; budgetMs: number };
  /** Show the elapsed/remaining budget in bash and claim_deliverable results every N tool calls (default 20). */
  budgetNoticeEveryToolCalls?: number;
  /** Live bounded activity; only safe file targets/fixed command labels, never prompts, model text, or raw arguments. */
  onActivity?: (event: WorkerActivity) => void;
  /** Abort the active model session when the owning execution is canceled. */
  signal?: AbortSignal;
}

/** An image passed to a vision-capable worker session. */
export interface WorkerImage {
  /** base64 payload without a data: prefix. */
  data: string;
  mimeType: string;
  /** Optional human-readable label used in the prompt. */
  label?: string;
}

export interface WorkerRun {
  result: WorkerResult;
  usage: WorkerUsage | null;
  error?: string;
  /** Number of tool executions performed by the worker session (context telemetry). */
  toolCalls?: number;
  /** Payload of the terminating tool when it is not a plain worker_result. */
  structured?: unknown;
  /**
   * What this attempt had already executed, in the idempotency notice's own
   * wording. A model takeover runs the task again in a FRESH session on the SAME
   * worktree, where the executed-action tracker — keyed by session id — starts
   * empty. Without this the replacement model cannot tell the tree holds another
   * model's partial edits, so it repeats work or "fixes" edits it never made.
   */
  executedActions?: string;
}

/**
 * Fresh-context worker execution (spec §12).
 *
 * Implementations must run each task in a fresh session with no inherited
 * reasoning. The real implementation uses Pi's SDK; tests use a fake.
 */
export interface WorkerExecutor {
  run(req: WorkerRequest): Promise<WorkerRun>;
}
