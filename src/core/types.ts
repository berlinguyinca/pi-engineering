/**
 * Core domain types for the Pi Engineering runtime.
 *
 * These types are the contract between the ledger, the worker runtime, the
 * context broker, verification, and the workflows. They are deliberately
 * storage-agnostic: persistence is the ledger's concern, not the domain model's.
 *
 * The design follows `docs/specs/pi-engineering-runtime-ledger-tournament-spec-v2.md`.
 */

export type EventType =
  | "work_item.created"
  | "work_item.updated"
  | "work_item.pr_linked"
  | "github.link_recorded"
  | "github.link_suggested"
  | "github.suggestion_resolved"
  | "github.link_corrected"
  | "github.evidence_stale"
  | "github.rereview_requested"
  | "github.gate_decided"
  | "plan.created"
  | "plan.recorded"
  | "plan.review_recorded"
  | "plan.projected"
  | "task.created"
  | "task.ready"
  | "task.started"
  | "task.completed"
  | "task.blocked"
  | "task.failed"
  | "task.updated"
  | "batch.dispatched"
  | "pool.admission"
  | "nightly.observed"
  | "agent.started"
  | "agent.completed"
  | "agent.failed"
  | "agent.heartbeat"
  | "incident.detected"
  | "candidate.created"
  | "candidate.changed"
  | "candidate.rejected"
  | "candidate.promoted"
  | "hypothesis.created"
  | "hypothesis.rejected"
  | "fact.verified"
  | "decision.proposed"
  | "decision.accepted"
  | "finding.created"
  | "finding.resolved"
  | "entity.updated"
  | "evidence.recorded"
  | "verification.started"
  | "verification.completed"
  | "review.started"
  | "review.completed"
  | "requirement.created"
  | "invariant.created"
  | "test-obligation.created"
  | "artifact.created"
  | "budget.warning"
  | "budget.exhausted"
  | "merge.requested"
  | "merge.completed"
  | "context.package.assembled"
  | "blackhole.lifecycle"
  | "blackhole.package.validated"
  | "blackhole.session.opened"
  | "blackhole.session.closed"
  | "blackhole.memory_worker"
  | "blackhole.compacted"
  | "blackhole.promotion.proposed"
  | "blackhole.promotion.decided"
  | "blackhole.recalled";

/**
 * Optional envelope fields (Missionless Execution Fabric, schema_version 2).
 * Every field is additive: lines written before them replay unchanged, and an
 * event carries none of them unless its writer supplied one.
 */
export interface EventMeta {
  /** The user-visible task this event belongs to (a work item id for ledger-owned work). */
  task_id?: string;
  session_id?: string;
  run_id?: string;
  correlation_id?: string;
  causation_id?: string;
  /** A second append with the same key returns the first event instead of writing again. */
  idempotency_key?: string;
  /**
   * The writer's authority epoch for this event's work item (a MissionStore lease generation).
   * Enforced at append: a generation lower than one already recorded is rejected
   * (LedgerAuthorityStaleError) and the event is not written.
   */
  authority_generation?: number;
}

export interface LedgerEvent extends EventMeta {
  event_id: string;
  /** 2 when the event carries EventMeta fields; absent on events written before them. */
  schema_version?: number;
  work_item_id: string | null;
  timestamp: string;
  actor: Actor;
  type: EventType;
  payload: Record<string, unknown>;
}

export type ActorType = "agent" | "user" | "system";

/**
 * True only for machine-generated evidence references (stored artifacts,
 * recorded evidence, test runs). Agent-authored text like "symbol://x" or a
 * free-form note is NOT machine evidence, so claims citing it stay hypotheses
 * (INV-006: hypotheses must never be silently promoted to facts).
 */
export function isMachineEvidence(ref: string | undefined | null): boolean {
  if (!ref) return false;
  return ref.startsWith("artifact://") || ref.startsWith("test-run://") || /^EVID-/i.test(ref);
}

export interface Actor {
  type: ActorType;
  run_id?: string;
  role?: WorkerRole;
  model?: string;
}

/** Worker roles defined by the spec. */
export type WorkerRole =
  | "planner"
  | "scout"
  | "implementer"
  | "debugger"
  | "test-designer"
  | "test-generator"
  | "reviewer"
  | "architecture-reviewer"
  | "security-review"
  | "performance-review"
  | "clean-room-challenger"
  | "summarizer";

export type RiskLevel = "low" | "medium" | "high" | "critical";

export type WorkItemStatus =
  | "DEFINED"
  | "PLANNING"
  | "READY"
  | "EXECUTING"
  | "VERIFYING"
  | "REVIEWING"
  | "INTEGRATING"
  | "COMPLETED"
  | "BLOCKED"
  | "FAILED"
  | "PARTIAL"
  | "CANCELLED"
  | "NEEDS_HUMAN"
  | "BUDGET_EXHAUSTED";

/** A GitHub pull request a work item produced or was handed (additive; recorded by `work_item.pr_linked`). */
export interface WorkItemPrLink {
  host: string;
  owner: string;
  repo: string;
  number: number;
  /** `https://<host>/<owner>/<repo>/pull/<n>`: the PR's canonical URL, derived from the four fields above. */
  url_canonical: string;
}

/** One ordered step of a recorded plan: the Ledger task it became and its title (bounded). */
export interface LedgerPlanStep {
  task_id: string;
  title: string;
}

/**
 * A durable plan record (`plan.recorded`): which Ledger tasks a plan work item decomposed into, in order. Additive;
 * revisions of one work item chain through `supersedes`. `id` is `<work_item_id>/<revision>`.
 */
export interface LedgerPlan {
  id: string;
  work_item_id: string;
  /** 1-based, contiguous per work item. */
  revision: number;
  /** Hex sha256 over the ordered steps. Identical steps never mint a new revision. */
  digest: string;
  steps: LedgerPlanStep[];
  /** Steps beyond the cap are counted here, not stored. */
  total_steps: number;
  /** An existing artifact-registry entry holding the plan, when the caller has one. */
  artifact?: { id: string; version: string };
  supersedes?: string;
  superseded_by?: string;
  recorded_at: string;
}

export interface WorkItem {
  id: string;
  goal: string;
  status: WorkItemStatus;
  risk: RiskLevel;
  repositories: string[];
  created_at: string;
  updated_at: string;
  current_candidate_id: string | null;
  incumbent_candidate_id: string | null;
  /** Why completion was refused (set with status BLOCKED by the completion gate); cleared by a later status change. */
  blocked_reason?: string | null;
}

export type CandidateStatus =
  | "CREATED"
  | "IMPLEMENTING"
  | "VERIFYING"
  | "ELIGIBLE"
  | "REVIEWING"
  | "PROMOTED"
  | "REJECTED";

export interface Candidate {
  id: string;
  work_item_id: string;
  parent_id: string | null;
  status: CandidateStatus;
  base_commit: string;
  /** Commit the candidate was last verified at; evidence recorded for another commit is stale. */
  head_commit?: string;
  /** Tree of `head_commit`, when the writer knows it. */
  tree?: string;
  branch: string;
  worktree_path: string | null;
  producer_run_id: string | null;
  producer_role: WorkerRole;
  diff: string | null;
  /** artifact:// URI to the full diff, read lazily via artifact_read (INV-001). */
  diff_artifact_uri: string | null;
  changed_files: string[];
  evidence_ids: string[];
  rejection_reason: string | null;
  created_at: string;
}

export type TaskKind = "implementation" | "investigation" | "test" | "review";

export interface Task {
  id: string;
  /** The plan's parent work item this task belongs to. */
  work_item_id: string;
  title: string;
  kind: TaskKind;
  depends_on: string[];
  status: "ready" | "started" | "completed" | "failed" | "blocked" | "proposed";
  scope_paths: string[];
  risk: RiskLevel;
  /** Work item produced when this task was executed (via the engineer pipeline). */
  result_work_item_id: string | null;
  /** Why the task was blocked, when a gate (not just a failed dependency) refused it. */
  blocked_reason?: string | null;
}

export type EvidenceTrust = "authoritative" | "deterministic" | "observed" | "reviewed" | "unverified";

export interface Evidence {
  id: string;
  candidate_id: string | null;
  type: string;
  tool: string;
  command: string | null;
  started_at: string;
  finished_at: string;
  exit_code: number;
  status: "passed" | "failed" | "error";
  summary: Record<string, unknown>;
  artifacts: string[];
  trust: EvidenceTrust;
}

export interface ArtifactMeta {
  id: string;
  category: string;
  uri: string;
  size: number;
  created_at: string;
  summary: string;
}

export type EntityStatus = "open" | "verified" | "rejected" | "resolved" | "accepted" | "implemented";

export interface LedgerEntity {
  id: string;
  kind: "requirement" | "invariant" | "fact" | "hypothesis" | "decision" | "finding" | "test-obligation";
  claim: string;
  status: EntityStatus;
  evidence: string[];
  confidence?: number;
  severity?: "info" | "low" | "medium" | "high" | "critical";
  candidate_id?: string;
  work_item_id?: string;
  created_at: string;
}

/** Bounded, structured result produced by a delegated worker (INV worker output contract). */
export interface Claim {
  claim: string;
  evidence: string;
}

export interface WorkerResult {
  status: "completed" | "blocked" | "failed";
  summary: string;
  claims: Claim[];
  evidence_refs: string[];
  new_hypotheses: string[];
  proposed_tasks: string[];
  /** Role-specific payload (e.g. candidate_id for implementers). */
  details: Record<string, unknown>;
  error?: string;
}

/** Aggregate context/autonomy telemetry for a workflow run (spec §41). */
export interface Telemetry {
  /** Worker invocations per role. */
  workers: Partial<Record<WorkerRole, number>>;
  /** Total tool executions across all worker sessions. */
  toolCalls: number;
  /** Verification stages executed. */
  verifyStages: number;
  /** Evidence records created. */
  evidence: number;
  /** Worker invocations that returned blocked/failed (proxy for needing help). */
  blockedOrFailedWorkers: number;
  /** Aggregate worker token usage. */
  inputTokens: number;
  outputTokens: number;
  contextTokens: number;
  turns: number;
}

/** Token/usage accounting for a single worker invocation. */
export interface WorkerUsage {
  /** Tokens the provider reported; null when it reported none (never 0 for "not reported"). */
  input: number | null;
  output: number | null;
  /** Reasoning tokens: a SUBSET of `output`, null when not reported. */
  thinking?: number | null;
  /** input + output (thinking is already inside output); null when neither was reported. */
  total?: number | null;
  /** Compactions run during the task. */
  compactions?: number;
  /** Largest output allowance (max_tokens) a request of the task was sent with. */
  maxTokens?: number | null;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
  model: string;
  /** Cut streams resumed in the same session after tool calls ran. */
  streamResumes?: number;
}

export interface TokenBudget {
  role: WorkerRole;
  targetTokens: number;
  hardMaxTokens: number;
}

/** Role budget table from spec §10.6. */
export const ROLE_BUDGETS: Record<WorkerRole, TokenBudget> = {
  planner: { role: "planner", targetTokens: 12000, hardMaxTokens: 32000 },
  scout: { role: "scout", targetTokens: 10000, hardMaxTokens: 24000 },
  implementer: { role: "implementer", targetTokens: 16000, hardMaxTokens: 40000 },
  debugger: { role: "debugger", targetTokens: 18000, hardMaxTokens: 48000 },
  "test-designer": { role: "test-designer", targetTokens: 10000, hardMaxTokens: 24000 },
  "test-generator": { role: "test-generator", targetTokens: 10000, hardMaxTokens: 24000 },
  // Review and prose-producing roles carry larger hard budgets: an independent
  // review must inspect a full diff/evidence set and write concrete findings
  // without being aborted at the context cap. A review that fails because the
  // worker hit the token budget is a false failure — the review didn't reject
  // the work, the harness cut it off.
  reviewer: { role: "reviewer", targetTokens: 24000, hardMaxTokens: 64000 },
  "architecture-reviewer": { role: "architecture-reviewer", targetTokens: 24000, hardMaxTokens: 64000 },
  "security-review": { role: "security-review", targetTokens: 24000, hardMaxTokens: 64000 },
  "performance-review": { role: "performance-review", targetTokens: 24000, hardMaxTokens: 64000 },
  "clean-room-challenger": { role: "clean-room-challenger", targetTokens: 24000, hardMaxTokens: 64000 },
  summarizer: { role: "summarizer", targetTokens: 8000, hardMaxTokens: 16000 },
};
