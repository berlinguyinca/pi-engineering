/**
 * Generic run execution seam (Missionless Execution Fabric, Phase 3).
 *
 * Extracts the broker's worktree dispatch, role restrictions, and execution
 * handles behind an interface that accepts task/run identifiers and policy,
 * not `missionId`. The existing `ExecutionBroker` remains the Mission-side
 * implementation; a Ledger-side implementation can satisfy the same contract
 * without creating a Mission.
 *
 * This is a seam, not a rewrite: the broker keeps its Mission coupling for
 * now, but new code can depend on this interface and be tested independently.
 */

/** Backend kinds the broker dispatches to. */
export type RunBackend = "agent" | "process" | "review" | "integration" | "validation" | "research";

/** Execution lifecycle states. */
export type RunStatus = "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELED";

/** Isolation mode for a run. */
export type RunIsolation = "none" | "worktree";

/** Risk profile that determines gate requirements. */
export type RunRiskProfile = "low" | "medium" | "high" | "critical";

/** Authority for dispatching a run (who authorized it and under what generation). */
export interface DispatchAuthority {
  /** The actor that authorized this dispatch. */
  actor: { kind: "human" | "agent" | "system"; id: string };
  /** Monotonic authority generation for fencing. */
  generation: number;
}

/** A run request: what to execute, where, and under what policy. */
export interface RunRequest {
  /** The task this run belongs to. */
  taskId: string;
  /** A unique identifier for this execution attempt. */
  runId: string;
  /** Which backend should execute this. */
  backend: RunBackend;
  /** The work to do (prompt, diff, review target, etc.). */
  payload: unknown;
  /** Isolation mode. */
  isolation: RunIsolation;
  /** Risk profile determining gate requirements. */
  risk: RunRiskProfile;
  /** Who authorized this dispatch. */
  authority: DispatchAuthority;
  /** Optional parent run (for recovery/repair). */
  parentRunId?: string;
  /** Abort signal from the caller. */
  signal?: AbortSignal;
  /** Timeout in milliseconds. */
  timeoutMs?: number;
}

/** A handle to a running (or completed) execution. */
export interface RunHandle {
  /** The run's unique identifier. */
  readonly runId: string;
  /** Current status. */
  readonly status: RunStatus;
  /** The worktree path, if isolated. */
  readonly worktree: string | null;
  /** The backend that is executing. */
  readonly backend: RunBackend | undefined;
  /** Cancel this execution (task stays resumable). */
  cancel(): Promise<void>;
  /** Steer the running execution with additional instructions. */
  steer(request: string): "delivered" | "not_running" | "no_channel";
  /** Request a checkpoint of the live execution now. */
  checkpoint?(): Promise<void>;
  /** Resolves when the execution reaches a terminal state. */
  readonly done: Promise<RunOutcome>;
}

/** The outcome of a completed run. */
export interface RunOutcome {
  readonly runId: string;
  readonly status: RunStatus;
  /** The commit hash if the run produced one. */
  readonly headCommit?: string;
  /** The tree hash if the run produced one. */
  readonly tree?: string;
  /** Error message if failed. */
  readonly error?: string;
  /** Evidence references produced by this run. */
  readonly evidenceRefs?: string[];
}

/**
 * The generic run executor contract.
 *
 * Implementations dispatch work to a backend, manage worktree isolation,
 * track execution state, and produce outcomes. They do NOT know about
 * Missions, MissionStore, or Mission-specific lifecycle states.
 */
export interface RunExecutor {
  /**
   * Dispatch a run for execution.
   *
   * Returns a handle that can be used to monitor, steer, or cancel the run.
   * The handle's `done` promise resolves when the run reaches a terminal state.
   */
  dispatch(request: RunRequest): Promise<RunHandle>;

  /**
   * Get the handle for a currently active run, if any.
   * Returns undefined if the run is not active in this process.
   */
  getActive(runId: string): RunHandle | undefined;

  /**
   * List all currently active runs.
   */
  listActive(): readonly RunHandle[];
}

/**
 * Queue management seam (Phase 3).
 *
 * Extracts the scheduler's conflict detection and dependency sorting behind
 * an interface that operates on task/run identifiers, not Missions.
 */
export interface RunQueue {
  /**
   * Enqueue a run request for execution when its dependencies are met.
   * Returns the position in the queue (0 = next to dispatch).
   */
  enqueue(request: RunRequest, dependencies: string[]): number;

  /**
   * Dequeue the next runnable request (all dependencies satisfied, no write
   * conflicts with currently running work). Returns undefined if nothing is
   * runnable.
   */
  dequeue(): RunRequest | undefined;

  /**
   * Mark a run as started (removes it from the "waiting" set).
   */
  markStarted(runId: string): void;

  /**
   * Mark a run as completed (frees its write domains).
   */
  markCompleted(runId: string): void;

  /**
   * Check if a run's write domains conflict with any currently running work.
   */
  hasWriteConflict(runId: string, writeDomains: string[]): boolean;
}

/**
 * Evidence policy evaluation seam (Phase 3).
 *
 * Pure function over candidate revision + acceptance criteria. Replaces the
 * Mission CompletionGate for Ledger-owned tasks. The existing CompletionGate
 * keeps judging Missions; this gives Ledger tasks the same discipline.
 */
export interface EvidencePolicy {
  /**
   * Evaluate whether a candidate revision satisfies the acceptance criteria.
   * Returns a verdict with blockers if incomplete.
   */
  evaluate(input: EvidencePolicyInput): EvidencePolicyVerdict;
}

/** Input to the evidence policy evaluator. */
export interface EvidencePolicyInput {
  /** The candidate revision being evaluated. */
  candidate: {
    id: string;
    headCommit?: string;
    tree?: string;
  };
  /** Acceptance criteria the candidate must satisfy. */
  criteria: readonly {
    id: string;
    description: string;
    required: boolean;
  }[];
  /** Evidence rows already recorded for this candidate. */
  evidence: readonly {
    type: string;
    status: "pass" | "fail" | "skip";
    summary: string;
  }[];
  /** Risk profile (higher risk = more gates required). */
  risk: RunRiskProfile;
}

/** Verdict from the evidence policy evaluator. */
export interface EvidencePolicyVerdict {
  /** Whether the candidate passes all required criteria. */
  passed: boolean;
  /** Blockers that prevent completion. */
  blockers: readonly string[];
  /** Criteria that were not met. */
  unmetCriteria: readonly string[];
}
