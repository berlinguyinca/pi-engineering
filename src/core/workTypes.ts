/**
 * Vocabulary for planned engineering work, shared by planning, routing, workspace
 * resolution and execution. Types only; this file imports nothing.
 */

/** A normalized, unique identifier. */
export type EntityId = string;

/** Workflow classes (spec 00 §5). */
export type WorkflowClass =
  | "conversation"
  | "research"
  | "investigation"
  | "engineering"
  | "review"
  | "engineering_review"
  | "incident_fix"
  | "refactor"
  | "migration"
  | "security_sensitive";

/** Semantic intents (spec 01 §Stage A). */
export type Intent =
  | "explain"
  | "research"
  | "investigate"
  | "implement"
  | "modify"
  | "refactor"
  | "fix"
  | "review"
  | "validate"
  | "release"
  | "security-review"
  | "migrate";

/** Mandatory gates that can be required by policy (spec 00 §6). */
export type RequiredGate =
  | "validation"
  | "independent_review"
  | "security_review"
  | "migration_validation"
  | "compatibility_review"
  | "dependency_validation";

export type RiskProfile = "low" | "medium" | "high" | "critical";

/** A model the operator chose explicitly for a session's missions. */
export interface OperatorModelPin {
  provider: string;
  id: string;
  /** When the operator chose it. */
  set_at: string;
  /**
   * The mission took the session's starting model; the operator never chose it.
   * It is still the model the mission runs on, but it is not waited on forever
   * when the gateway has no capacity for it.
   */
  implicit?: true;
}

export type TaskKind =
  | "agent"
  | "process"
  | "review"
  | "integration"
  | "validation"
  | "approval"
  | "aggregation"
  | "research";

export type IsolationMode = "none" | "worktree";

export type FailurePolicy = "retry" | "replan" | "repair" | "block" | "ask_user";

/** Bounded checkpoint cadence for one task execution. */
export interface TaskCheckpointPolicy {
  /** Persist after this many meaningful worker activity records. */
  activity_milestone: number;
  /** Persist this long before the execution deadline. */
  before_deadline_ms: number;
}

/** Immutable durable authority for a checkpoint-derived replacement task. */
export interface TaskRecoveryAuthority {
  recoveryDecisionId: EntityId;
  expectedReplacementFingerprint: string;
  originalTaskId: EntityId;
  originalExecutionId: EntityId;
  checkpointId: EntityId;
  supersessionId: EntityId;
  resumptionGeneration: number;
}

/** A canonical filesystem root explicitly authorized for a mission. */
export interface AuthorizedRoot {
  canonicalPath: string;
  source: "launch_cwd" | "explicit_user_path" | "existing_manifest" | "request_repo_reference";
  access: "read" | "write";
}

/** One Git repository bound into a mission workspace. */
export interface RepositoryBinding {
  repoId: EntityId;
  canonicalRoot: string;
  remote?: string;
  baseRef: string;
  baseSha: string;
  writableDomains: string[];
  validationProfileRef?: string;
}

/** Durable authority and repository topology for a material mission. */
export interface WorkspaceManifest {
  manifestId: EntityId;
  missionId: EntityId;
  generation: number;
  authorizedRoots: AuthorizedRoot[];
  repositories: RepositoryBinding[];
  dependencyEdges: Array<{ fromRepoId: EntityId; toRepoId: EntityId }>;
  hash: string;
  createdAt: string;
}

/** Result of the semantic + policy router (spec 01). */
export interface IntentResult {
  intent: Intent[];
  confidence: number;
  suggested_workflow: WorkflowClass;
  risk_hints: string[];
  needs_scout: boolean;
  /** True when deterministic policy upgraded the workflow from the semantic guess. */
  escalated: boolean;
  reasons: string[];
}

/** A task as planned, before it is stored and dispatched. */
export interface PlanTaskInput {
  task_id?: string;
  kind: TaskKind;
  role: string;
  objective: string;
  depends_on: EntityId[];
  priority: number;
  mutates_repo: boolean;
  write_domains: string[];
  isolation: IsolationMode;
  execution_requirements: Record<string, unknown>;
  max_attempts: number;
  failure_policy: FailurePolicy;
  /** Repository-scoped execution authority. Absent on legacy events. */
  repo_id?: EntityId;
  /** Stable acceptance criteria this task is responsible for. */
  acceptance_ids?: EntityId[];
  /** Explicit bounded outputs used to split and reconcile work. */
  deliverables?: string[];
  /** Hard wall-clock budget for one execution attempt. */
  execution_budget_ms?: number;
  /** Durable checkpoint cadence. */
  checkpoint_policy?: TaskCheckpointPolicy;
  /** Artifact classes the worker must return. */
  required_output_artifacts?: string[];
  /** Candidate revision generation this task may affect. */
  candidate_generation?: number;
  /** Mission ownership generation at dispatch. */
  mission_generation?: number;
  /** Explicit mission-resumption epoch at dispatch. */
  resumption_generation?: number;
  /** Fences results from revoked or expired owners. */
  fencing_token?: number;
  /** Durable diagnostic attached by a lifecycle transition. */
  failure_reason?: string;
  /** Durable checkpoint lineage; never reconstructed from model requirements. */
  recovery_authority?: TaskRecoveryAuthority;
  /** Independently Git-verified candidate base for a fresh gate-repair worker. */
  repair_base_candidate_sha?: string;
  /** Immutable full replacement/manifest/checkpoint fingerprint for replay and dispatch. */
  replacement_spec_fingerprint?: string;
  /** Bounded planner context (relevant files, verification) handed to the worker as contextRef. */
  context_ref?: string;
}
