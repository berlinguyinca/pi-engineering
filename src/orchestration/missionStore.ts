/**
 * Durable Mission / Task / Execution store (spec 00 §3, spec 02 persistence).
 *
 * Event-sourced over the shared `EventStoreBackend` contract: every mutation
 * appends an event and the store replays the stream to rebuild an in-memory
 * materialized view on open. Mission/task/execution state therefore survives
 * process restart and is reconstructable/auditable from events — execution
 * state lives in the authoritative event store, not only in semantic memory.
 *
 * Reuses the existing durable backends (`JsonlEventStore`, ledger adapter).
 */

import { id } from "../core/ids.ts";
import type { EventStoreBackend, StoredEvent } from "../platform/eventstore/backend.ts";
import { type LineageEmitter, lineageNodeId } from "../runtime/herdr/lineage.ts";
import {
  type CheckpointRefsInput,
  attachCheckpointRefs,
  buildCheckpointRefs,
} from "../runtime/host/handoffCheckpointRefs.ts";
import {
  type HandoffEndpoint,
  type HandoffRecord,
  type HandoffState,
  nextStates,
  validateHandoffRecord,
} from "../runtime/host/handoffKinds.ts";
import { type CanonicalLifecycleState, LIFECYCLE_SCHEMA_VERSION, toCanonical } from "./canonicalLifecycle.ts";
import {
  buildCandidateEvidenceIdentity,
  hashCandidateEvidenceIdentity,
  taskCoverageFingerprint,
  validateAcceptanceResults,
} from "./evidence.ts";
import { type HandoffVerification, type HandoffVerifyDeps, verifyHandoffCheckpoint } from "./handoffProtocol.ts";
import { failureFingerprint } from "./recovery.ts";
import {
  ROUTING_REASONS,
  type RoutingDecision,
  normalizeRoutingDecision,
  sameRoutingDecision,
} from "./routingDecision.ts";
import { assertMissionTransition, assertTaskTransition } from "./state.ts";
import type {
  CandidateEvidenceIdentity,
  CandidateRevision,
  DiskSuspendEpisode,
  EvidenceInvalidation,
  Execution,
  ExecutionStatus,
  FailureCategory,
  FailureClassification,
  LeaseTransition,
  Mission,
  MissionLease,
  MissionResumption,
  MissionScopeSupplement,
  MissionStatus,
  MissionStop,
  OperatorModelPin,
  OrchestrationTask,
  ReconstructedCandidateSource,
  RecoveryDecision,
  RecoveryStatus,
  RepositoryLease,
  ReviewEvidence,
  ReviewFinding,
  TaskCheckpoint,
  TaskStatus,
  TaskSupersession,
  TaskTransitionMetadata,
  ValidationEvidence,
  WorkspaceManifest,
} from "./types.ts";

export interface DagProjection {
  missionId: string;
  /** Task node ids, dependency edges `[from, to]` and issue links `[task, issue]` as last projected. */
  tasks: string[];
  dependencies: Array<[string, string]>;
  issueLinks: Array<[string, string]>;
}

import {
  type GithubGateDecision,
  type GithubLinkPatch,
  type GithubLinkRecord,
  type GithubLinkSuggestion,
  type GithubRereviewRequest,
  type GithubStaleSignal,
  linkIdFor,
} from "../github/types.ts";

function applyGithubLinkPatch(link: GithubLinkRecord, patch: GithubLinkPatch): GithubLinkRecord {
  return {
    ...link,
    ...(patch.status ? { status: patch.status } : {}),
    ...(patch.notFoundCount !== undefined ? { notFoundCount: patch.notFoundCount } : {}),
    ...(patch.epoch !== undefined ? { epoch: patch.epoch } : {}),
    observed: { ...link.observed, ...(patch.observed ?? {}) },
  };
}

export type OrchestrationEventType =
  | "mission.created"
  | "mission.updated"
  | "mission.completed"
  | "mission.failed"
  | "task.created"
  | "task.ready"
  | "task.started"
  | "task.completed"
  | "task.failed"
  | "task.retried"
  | "task.canceled"
  | "task.steered"
  | "task.authority_assigned"
  | "execution.created"
  | "execution.started"
  | "execution.completed"
  | "execution.failed"
  | "execution.canceled"
  | "finding.created"
  | "finding.resolved"
  | "handoff.created"
  | "handoff.transitioned"
  | "workspace.authorized"
  | "workspace.rebound"
  | "workspace.rebind_failed"
  | "task.checkpointed"
  | "task.model_switched"
  | "task.routing_decided"
  | "task.split"
  | "task.superseded"
  | "failure.classified"
  | "recovery.planned"
  | "recovery.started"
  | "recovery.succeeded"
  | "recovery.failed"
  | "recovery.exhausted"
  | "execution.orphaned"
  | "execution.reconciled"
  | "execution.late_result_rejected"
  | "lease.acquired"
  | "lease.renewed"
  | "lease.expired"
  | "lease.fenced"
  | "evidence.invalidated"
  | "github.link_recorded"
  | "github.link_suggested"
  | "github.suggestion_resolved"
  | "github.link_corrected"
  | "github.evidence_stale"
  | "github.rereview_requested"
  | "github.gate_decided"
  | "dag.projected"
  | "candidate.changed"
  | "evidence.validation_recorded"
  | "evidence.review_recorded"
  | "execution.gate_evidence_published"
  | "mission.resumed"
  | "mission.stopped"
  | "mission.scope_supplemented"
  | "mission.disk_suspend_marked"
  | "mission.disk_suspend_resolved"
  | "spec.stage"
  | "spec.revision"
  | "spec.review"
  | "spec.approval"
  | "spec.invalidation"
  | "spec.materialized"
  | "plan.revision"
  | "plan.policy"
  | "plan.decision"
  | "lane.acquired"
  | "lane.released"
  | "lane.wait"
  | "lane.stale_taken"
  | "lane.index_corrupt"
  | "repository.wait"
  | "repository.wait_cleared";

export interface RepositoryWait {
  missionId: string;
  repoId: string;
  holderMissionId: string;
  holderOwnerId: string;
}

const LEGACY_AUTHORITY_LOSS =
  /stale (?:mission|repository) (?:fencing|resumption)|lease expired|lease renewal failed|custody of another live session/;

const ORCHESTRATION_EVENT_TYPES: ReadonlySet<string> = new Set<OrchestrationEventType>([
  "mission.created",
  "mission.updated",
  "mission.completed",
  "mission.failed",
  "task.created",
  "task.ready",
  "task.started",
  "task.completed",
  "task.failed",
  "task.retried",
  "task.canceled",
  "task.steered",
  "task.authority_assigned",
  "execution.created",
  "execution.started",
  "execution.completed",
  "execution.failed",
  "execution.canceled",
  "finding.created",
  "finding.resolved",
  "handoff.created",
  "handoff.transitioned",
  "workspace.authorized",
  "workspace.rebound",
  "workspace.rebind_failed",
  "task.checkpointed",
  "task.model_switched",
  "task.routing_decided",
  "task.split",
  "task.superseded",
  "failure.classified",
  "recovery.planned",
  "recovery.started",
  "recovery.succeeded",
  "recovery.failed",
  "recovery.exhausted",
  "execution.orphaned",
  "execution.reconciled",
  "execution.late_result_rejected",
  "lease.acquired",
  "lease.renewed",
  "lease.expired",
  "lease.fenced",
  "evidence.invalidated",
  "github.link_recorded",
  "github.link_suggested",
  "github.suggestion_resolved",
  "github.link_corrected",
  "github.evidence_stale",
  "github.rereview_requested",
  "github.gate_decided",
  "dag.projected",
  "candidate.changed",
  "evidence.validation_recorded",
  "evidence.review_recorded",
  "execution.gate_evidence_published",
  "mission.resumed",
  "mission.stopped",
  "mission.scope_supplemented",
  "mission.disk_suspend_marked",
  "mission.disk_suspend_resolved",
  "spec.stage",
  "spec.revision",
  "spec.review",
  "spec.approval",
  "spec.invalidation",
  "spec.materialized",
  "plan.revision",
  "plan.policy",
  "plan.decision",
  "lane.acquired",
  "lane.released",
  "lane.wait",
  "lane.stale_taken",
  "lane.index_corrupt",
  "repository.wait",
  "repository.wait_cleared",
  "lane.acquired",
  "lane.released",
  "lane.wait",
  "lane.stale_taken",
  "lane.index_corrupt",
]);

export interface OrchestrationEvent {
  event_id: string;
  mission_id: string;
  timestamp: string;
  type: OrchestrationEventType;
  actor: "system" | "user" | "agent";
  payload: Record<string, unknown>;
}

export interface LateExecutionEvidence extends Record<string, unknown> {
  kind: "backend_result" | "backend_error" | "checkpoint" | "integration";
  exitStatus: string | null;
  summary: string | null;
  error: string | null;
  artifactRefs: string[];
  findings: Array<Record<string, unknown>>;
  handoffs: Array<Record<string, unknown>>;
  recovery: Array<Record<string, unknown>>;
  gate: Record<string, unknown> | null;
}

export interface MissionCreateInput {
  mission_id?: string;
  title: string;
  goal: string;
  user_request: string;
  repository: string;
  base_ref: string;
  constraints?: string[];
  risk_profile: Mission["risk_profile"];
  workflow_class: Mission["workflow_class"];
  parent_session_id?: string | null;
}

export interface TaskCreateInput {
  task_id?: string;
  mission_id: string;
  kind: OrchestrationTask["kind"];
  role: string;
  objective: string;
  depends_on?: string[];
  priority?: number;
  mutates_repo?: boolean;
  write_domains?: string[];
  isolation?: OrchestrationTask["isolation"];
  execution_requirements?: Record<string, unknown>;
  max_attempts?: number;
  failure_policy?: OrchestrationTask["failure_policy"];
  repo_id?: string;
  acceptance_ids?: string[];
  deliverables?: string[];
  execution_budget_ms?: number;
  checkpoint_policy?: OrchestrationTask["checkpoint_policy"];
  required_output_artifacts?: string[];
  candidate_generation?: number;
  mission_generation?: number;
  resumption_generation?: number;
  fencing_token?: number;
  recovery_authority?: OrchestrationTask["recovery_authority"];
  repair_base_candidate_sha?: string;
  replacement_spec_fingerprint?: string;
}

/** Non-authority mission metadata that may be changed without a lifecycle operation. */
export type MissionUpdatePatch = Partial<
  Pick<
    Mission,
    | "constraints"
    | "artifact_refs"
    | "decision_refs"
    | "required_gates"
    | "operator_model_pin"
    | "operator_model_decided_at"
    | "operator_paused_at"
    | "execution_mode"
  >
>;

export interface MissionTransitionOptions {
  recoveryDecisionId?: string;
}

export interface MissionCompletionOptions {
  expectedResumptionGeneration: number;
}

export interface MissionRevisionFence {
  revision: number;
  status: MissionStatus;
  resumptionGeneration: number;
  blockedEpisodeId: string | null;
}

export interface GateEvidencePublication {
  executionId: string;
  exitStatus: string;
  artifactRefs: string[];
  usage: Execution["usage"];
  /**
   * P4 provenance: the model that actually served the gate run. Gate executions
   * (review/integration/validation) settle through this publication rather than
   * the setExecutionStatus path, so the serving model must flow through here to
   * reach the execution record's `model` field (what /mission-status reads).
   */
  model?: string;
  recoveredMerged?: NonNullable<Execution["recovered_merged"]>;
  reviewedRecovered?: NonNullable<Execution["reviewed_recovered"]>;
  identity: CandidateEvidenceIdentity;
  reason: string;
  validationEvidence?: Omit<ValidationEvidence, "identity" | "identityHash" | "recordedAt">;
  reviewEvidence?: Omit<ReviewEvidence, "identity" | "identityHash" | "recordedAt">;
}

/** Bounded, inspectable record of an event that could not be persisted. */
export interface MissionPersistenceDiagnostic {
  eventId: string;
  eventType: string;
  missionId: string;
  eventTimestamp: string;
  message: string;
}

const MAX_PERSISTENCE_DIAGNOSTICS = 50;
const MISSION_UPDATE_FIELDS = new Set<keyof MissionUpdatePatch>([
  "constraints",
  "artifact_refs",
  "decision_refs",
  "required_gates",
  "operator_model_pin",
  "operator_paused_at",
  "operator_model_decided_at",
  "execution_mode",
]);
const TASK_TRANSITION_METADATA_FIELDS = new Set<keyof TaskTransitionMetadata>([
  "attempt",
  "assigned_execution_id",
  "failure_reason",
]);
const TERMINAL_TASK_STATUSES = new Set<TaskStatus>(["SUCCEEDED", "FAILED", "CANCELED", "SKIPPED"]);

/**
 * (#416) Transient/interruption categories that a concurrent disk-pressure
 * suspend explains for a task that was RUNNING at suspend time. Genuine
 * defects — validation, review, merge, authorization, scope, requirement,
 * deadlock — are deliberately absent: a disk outage never excuses them.
 */
const DISK_SUSPENDED_EXCUSABLE: ReadonlySet<FailureCategory> = new Set([
  "PROVIDER_TRANSIENT",
  "PROVIDER_PERMANENT",
  "TASK_BUDGET_EXHAUSTED",
  "ORPHANED_EXECUTION",
  "INVALID_WORKER_OUTPUT",
  "PERSISTENCE_FAILURE",
  "EVIDENCE_UNAVAILABLE",
]);
const RECOVERY_TRANSITIONS: Record<RecoveryStatus, ReadonlyArray<RecoveryStatus>> = {
  planned: ["started", "failed", "exhausted"],
  started: ["succeeded", "failed", "exhausted"],
  succeeded: [],
  failed: [],
  exhausted: [],
};

function persistenceErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown persistence error";
}

/** Rebuild a routing decision from its event; malformed payloads are ignored. */
function decisionFromPayload(e: OrchestrationEvent): RoutingDecision | undefined {
  const p = e.payload;
  if (typeof p.task_id !== "string" || typeof p.role !== "string" || !ROUTING_REASONS.has(p.reason as string)) {
    return undefined;
  }
  const text = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
  return normalizeRoutingDecision({
    missionId: e.mission_id,
    taskId: p.task_id,
    role: p.role,
    pin: text(p.pin) ?? null,
    chosen: text(p.chosen) ?? null,
    reason: p.reason as RoutingDecision["reason"],
    ...(text(p.refusal) ? { refusal: text(p.refusal) } : {}),
    ...(text(p.from) ? { from: text(p.from) } : {}),
    ...(text(p.to) ? { to: text(p.to) } : {}),
    ...(text(p.error_class) ? { errorClass: text(p.error_class) } : {}),
    at: e.timestamp,
  });
}

/** Maps a platform StoredEvent back to an orchestration event. */
function fromStored(e: StoredEvent): OrchestrationEvent {
  return {
    event_id: e.event_id,
    mission_id: (e.payload.mission_id as string) ?? e.run_id ?? "",
    timestamp: e.timestamp,
    type: e.type as OrchestrationEventType,
    actor: (e.payload.actor as OrchestrationEvent["actor"]) ?? "system",
    payload: e.payload,
  };
}

/** A mission's canonical lifecycle state and the projection version that produced it. */
export interface CanonicalLifecycle {
  canonicalState: CanonicalLifecycleState;
  lifecycleSchemaVersion: number;
}

interface CanonicalLifecycleRecord extends CanonicalLifecycle {
  /** The `MissionStatus` this record was written for; a later status makes it stale. */
  status: MissionStatus;
}

/** Thrown by `MissionStore.addHandoffRecord` when a handoff record fails validation. */
export class HandoffRecordError extends Error {
  readonly errors: readonly string[];
  constructor(errors: readonly string[]) {
    super(`invalid handoff record: ${errors.join("; ")}`);
    this.name = "HandoffRecordError";
    this.errors = errors;
  }
}

export class MissionStore {
  private readonly backend: EventStoreBackend;
  private readonly missions = new Map<string, Mission>();
  /**
   * The canonical lifecycle image recorded by the last transition, with the
   * status it was recorded for. Rebuilt on replay from the transition event;
   * a journal written before the field existed leaves no entry and is derived
   * with `toCanonical` on read, never written back.
   */
  private readonly canonicalRecords = new Map<string, CanonicalLifecycleRecord>();
  private readonly tasks = new Map<string, OrchestrationTask>();
  /** Tasks currently waiting for another mission's repository lease (informational, in-memory). */
  private readonly repositoryWaits = new Map<string, RepositoryWait>();
  /** Latest model-routing decision per `taskId|role`; rebuilt on replay from task.routing_decided. */
  private readonly routingDecisions = new Map<string, RoutingDecision>();
  private readonly executions = new Map<string, Execution>();
  private readonly findings = new Map<string, ReviewFinding>();
  private readonly handoffRecords = new Map<string, HandoffRecord>();
  private readonly workspaceManifests = new Map<string, WorkspaceManifest>();
  private readonly taskCheckpoints = new Map<string, TaskCheckpoint>();
  /** Replay-stable position of the most recent durable event for each checkpoint lineage. */
  private readonly taskCheckpointLastEventOrdinals = new Map<string, number>();
  private taskCheckpointEventOrdinal = 0;
  private readonly failureClassifications = new Map<string, FailureClassification>();
  private readonly recoveryDecisions = new Map<string, RecoveryDecision>();
  private readonly taskSupersessions = new Map<string, TaskSupersession>();
  private readonly evidenceInvalidations = new Map<string, EvidenceInvalidation>();
  /** Optional GitHub linkage (T05): inert unless something records into it. */
  private readonly githubLinks = new Map<string, GithubLinkRecord>();
  private readonly githubSuggestions = new Map<string, GithubLinkSuggestion>();
  private readonly githubStaleSignals = new Map<string, GithubStaleSignal>();
  private readonly githubRereviews = new Map<string, GithubRereviewRequest>();
  private readonly githubGates = new Map<string, GithubGateDecision>();
  private readonly dagProjections = new Map<string, DagProjection>();
  private readonly candidates = new Map<string, CandidateRevision>();
  private readonly validationEvidence = new Map<string, ValidationEvidence>();
  private readonly reviewEvidence = new Map<string, ReviewEvidence>();
  private readonly candidateExecutionIds = new Set<string>();
  private readonly authoritativeExecutionStartOrder = new Map<string, number>();
  private executionStartSequence = 0;
  private readonly evidenceReplayErrors = new Map<string, string[]>();
  private readonly missionLeases = new Map<string, MissionLease>();
  private readonly repositoryLeases = new Map<string, RepositoryLease>();
  /** Last epochs survive release/expiry so a restarted owner cannot reuse a token. */
  private readonly missionLeaseEpochs = new Map<string, MissionLease>();
  private readonly repositoryLeaseEpochs = new Map<string, RepositoryLease>();
  private readonly missionResumptions: MissionResumption[] = [];
  private readonly missionStops: MissionStop[] = [];
  private readonly scopeSupplements: MissionScopeSupplement[] = [];
  /** (#416) disk-pressure suspend episodes, oldest first. */
  private readonly diskSuspendEpisodes: DiskSuspendEpisode[] = [];
  private readonly specRevisions = new Map<string, import("./specApproval.ts").MissionSpecRevision>();
  private readonly specReviews = new Map<string, import("./specApproval.ts").SpecReviewEvidence>();
  private readonly specApprovals = new Map<string, import("./specApproval.ts").SpecApproval>();
  private readonly specStages: import("./specApproval.ts").SpecStageAttempt[] = [];
  private readonly planRevisions: import("../plan/planRecords.ts").PlanRevisionRecord[] = [];
  private readonly planPolicies: import("../plan/planRecords.ts").PlanPolicyRecord[] = [];
  private readonly planDecisions: import("../plan/planRecords.ts").PlanDecisionRecord[] = [];
  private readonly specInvalidations = new Map<string, { approvalId: string; reason: string; fencingToken: number }>();
  private readonly specMaterializations: Array<{
    missionId: string;
    approvalId: string;
    semanticSpecHash: string;
    created: string[];
    reused: string[];
  }> = [];
  private readonly persistenceErrors: MissionPersistenceDiagnostic[] = [];
  private readonly executionRejectionReasons = new Map<string, string>();
  private readonly resumptionWriteFailures = new Map<string, Set<string>>();
  private readonly pendingWrites: Array<{
    event: OrchestrationEvent;
    stored: StoredEvent;
  }> = [];
  private emitChain: Promise<void> = Promise.resolve();
  /** Optional lineage emitter (T02). Null = no lineage; every hook below is then a no-op. */
  private lineage: LineageEmitter | null = null;
  /** Logical agents (one per task) whose node was upserted, and whether they are currently ended. */
  private readonly lineageAgents = new Map<string, "live" | "ended">();

  private constructor(backend: EventStoreBackend) {
    this.backend = backend;
  }

  /**
   * Attach (or detach with null) the lineage emitter. Hooks fire from the
   * mutators only, never from `apply()`, so replaying history on open emits nothing.
   */
  setLineage(emitter: LineageEmitter | null): void {
    this.lineage = emitter;
  }

  /** Run a lineage hook fire-and-forget: absent emitter = no-op, errors never reach the caller. */
  private lineageDo(hook: (lineage: LineageEmitter) => void): void {
    const lineage = this.lineage;
    if (!lineage) return;
    try {
      hook(lineage);
    } catch {
      // lineage is observational; it must never disturb the mission path
    }
  }

  /** Model-driven executions only: process/integration/validation runs are not agents. */
  private lineageAgentExecution(ex: Execution): boolean {
    return ex.backend === "agent" || ex.backend === "research" || ex.backend === "review";
  }

  private lineageAttemptEnded(ex: Execution, state: "done" | "failed" | "cancelled", reason?: string): void {
    if (!this.lineageAgentExecution(ex)) return;
    this.lineageDo((l) => {
      const ended = ex.ended_at ?? undefined;
      l.attemptState(
        { attempt: ex.execution_id, agent: ex.task_id, missionId: ex.mission_id, taskId: ex.task_id },
        state,
        "end", // an attempt ends once: a retried end dedupes
        reason ?? ex.exit_status ?? undefined,
        ended,
      );
      // The agent's state is the aggregate of its attempts: it ends only when none is still live.
      const stillLive = [...this.executions.values()].some(
        (other) =>
          other.task_id === ex.task_id &&
          other.execution_id !== ex.execution_id &&
          (other.status === "PENDING" || other.status === "RUNNING"),
      );
      if (!stillLive) {
        this.lineageAgents.set(ex.task_id, "ended");
        l.agentState(
          { agent: ex.task_id, missionId: ex.mission_id, taskId: ex.task_id },
          state,
          `end:${ex.execution_id}`,
          reason ?? ex.exit_status ?? undefined,
          ended,
        );
      }
    });
  }

  /**
   * A worker review's verdict becomes a `review:` node, a `reviewed` edge bound to the exact candidate commit, and
   * a `produced` edge from the reviewing attempt. The edge targets the commit, not a PR: only a trusted reviewer's
   * edge on a PR counts toward Herdr's quorum, so Pi's own record never poses as a quorum vote. Reviews that were
   * not valid or not accessible are never projected (no verdict was given).
   */
  private lineageReviewRecorded(ev: ReviewEvidence): void {
    if (!ev.outputValid || !ev.accessible) return;
    const sha = ev.identity.candidateSha;
    this.lineageDo((l) => {
      const review = lineageNodeId("review", ev.evidenceId);
      const commit = lineageNodeId("commit", sha);
      const scope = { mission_id: ev.missionId, task_id: ev.taskId };
      l.nodeUpsert(
        review,
        {
          label: `review ${ev.verdict}`,
          state: "done",
          attrs: {
            verdict: ev.verdict,
            independence: ev.independenceMode,
            findings: ev.findings.length,
            candidate_sha: sha,
            commit: sha,
          },
        },
        `review:${ev.evidenceId}`,
        scope,
        ev.recordedAt,
      );
      l.nodeUpsert(commit, { label: sha.slice(0, 12), attrs: { sha } }, `review-commit:${sha}`, scope, ev.recordedAt);
      l.edgeAdd(
        "reviewed",
        review,
        commit,
        `review:${ev.evidenceId}`,
        { commit: sha, verdict: ev.verdict, independence: ev.independenceMode },
        scope,
        ev.recordedAt,
      );
      l.edgeAdd(
        "produced",
        lineageNodeId("attempt", ev.executionId),
        review,
        `review-produced:${ev.evidenceId}`,
        {},
        scope,
        ev.recordedAt,
      );
    });
  }

  /**
   * A rollover is the successor session taking over. Open handoff records of the mission that named the replaced
   * session as predecessor are acknowledged with the observed successor, but only when they carry a checkpoint AND the
   * verify-before-revoke protocol already ran for them (`verifiedAt` and `sourceFencedAt`, stamped only by
   * `verifyHandoff` / `fenceHandoffSource`). Observation supplies the successor's identity and nothing else: it never
   * stands in for verification, so a checkpoint-bearing record that was not verified and fenced is left for the handoff
   * driver (`HandoffDriver`), which runs `executeHandoff`. Records without a checkpoint are untouched, as before (they
   * keep the direct `acknowledgeHandoff` path). Records carry no execution id, so when another live execution of the
   * mission still holds the replaced session the owner is ambiguous and nothing is advanced. Bookkeeping only: any
   * failure is swallowed, because the checkpoint or status update that observed the rollover is already durable and
   * must not be reported as failed.
   */
  private acknowledgeObservedHandoffs(ex: Execution, previous: string | null, next: string | null): void {
    if (!previous || !next || previous === next || !this.lineageAgentExecution(ex)) return;
    try {
      const shared = [...this.executions.values()].some(
        (other) =>
          other.execution_id !== ex.execution_id &&
          other.mission_id === ex.mission_id &&
          other.session_id === previous &&
          other.status !== "SUCCEEDED" &&
          other.status !== "FAILED" &&
          other.status !== "CANCELED",
      );
      if (shared) return;
      const open = [...this.handoffRecords.values()].filter(
        (r) =>
          r.missionId === ex.mission_id &&
          r.predecessor.sessionId === previous &&
          r.checkpointSha &&
          r.state === "validated" &&
          r.verifiedAt &&
          r.sourceFencedAt,
      );
      for (const record of open) {
        try {
          this.acknowledgeHandoff(record.id, { sessionId: next, generation: record.predecessor.generation + 1 });
        } catch {
          // one record's failure must not strand the others
        }
      }
    } catch {
      // see above: never surface handoff bookkeeping failures to the caller
    }
  }

  /** A model session attached to (or replacing the one on) an attempt. */
  private lineageSessionChange(ex: Execution, previous: string | null, next: string | null, at: string): void {
    if (!next || next === previous || !this.lineageAgentExecution(ex)) return;
    this.lineageDo((l) =>
      previous
        ? l.sessionRolledOver({
            agent: ex.task_id,
            attempt: ex.execution_id,
            fromSession: previous,
            toSession: next,
            missionId: ex.mission_id,
            taskId: ex.task_id,
            transition: `${previous}>${next}`,
            at,
          })
        : l.sessionAttached({
            agent: ex.task_id,
            attempt: ex.execution_id,
            session: next,
            missionId: ex.mission_id,
            taskId: ex.task_id,
            transition: `attach:${next}`,
            at,
          }),
    );
  }

  /** Open a store over a backend, replaying existing events. */
  static open(backend: EventStoreBackend): MissionStore {
    const store = new MissionStore(backend);
    for (const e of backend.all()) store.apply(fromStored(e));
    return store;
  }

  /** Replay a stream of events without retaining them (compaction verification over huge logs). */
  static fromEvents(events: Iterable<StoredEvent>): MissionStore {
    const empty: EventStoreBackend = {
      append: async (event) => event,
      appendConditionally: async (event) => event,
      appendAll: async () => undefined,
      all: () => [],
      get: () => undefined,
      count: () => 0,
    };
    const store = new MissionStore(empty);
    store.replayEvents(events);
    return store;
  }

  /** Apply already-durable events to this store's in-memory state (replay only; nothing is appended). */
  replayEvents(events: Iterable<StoredEvent>): void {
    for (const e of events) this.apply(fromStored(e));
  }

  /**
   * A canonical JSON image of everything replay derives, for proving two logs
   * replay to identical state. Map entries are sorted so insertion order (which
   * a compacted log may change) does not matter.
   */
  stateDigest(): string {
    const skipped = new Set(["backend", "emitChain", "pendingWrites", "lineage"]);
    const image: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(this)) {
      if (skipped.has(key)) continue;
      image[key] =
        value instanceof Map
          ? [...value.entries()].sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))
          : value instanceof Set
            ? [...value].sort()
            : value;
    }
    return JSON.stringify(image, (_key, value) =>
      value instanceof Map
        ? [...value.entries()].sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))
        : value instanceof Set
          ? [...value].sort()
          : value,
    );
  }

  private emit(
    type: OrchestrationEventType,
    missionId: string,
    payload: Record<string, unknown>,
    timestamp = new Date().toISOString(),
  ): OrchestrationEvent {
    const durablePayload = structuredClone(payload);
    const event: OrchestrationEvent = {
      event_id: id("oevt"),
      mission_id: missionId,
      timestamp,
      type,
      actor: (durablePayload.actor as OrchestrationEvent["actor"]) ?? "system",
      payload: durablePayload,
    };
    const stored: StoredEvent = {
      event_id: event.event_id,
      timestamp: event.timestamp,
      type: event.type,
      project_id: null,
      run_id: missionId,
      worker_id: null,
      payload: durablePayload,
    };
    if (type !== "task.routing_decided") this.advanceMissionRevision(missionId);
    this.pendingWrites.push({ event, stored });
    this.scheduleDrain();
    return event;
  }

  private scheduleDrain(): void {
    const drain = this.emitChain.then(() => this.drainPending());
    // Background persistence must not create an unhandled rejection. The
    // failed head remains queued; flush() performs a retry and reports failure.
    this.emitChain = drain.catch(() => undefined);
  }

  private async drainPending(): Promise<void> {
    while (this.pendingWrites.length > 0) {
      const pending = this.pendingWrites[0]!;
      try {
        await this.backend.append(pending.stored);
      } catch (error) {
        this.recordPersistenceFailure(pending.event, error);
        throw error;
      }
      this.pendingWrites.shift();
      this.clearPersistenceFailure(pending.event.event_id);
    }
  }

  private recordPersistenceFailure(event: OrchestrationEvent, error: unknown): void {
    const diagnostic: MissionPersistenceDiagnostic = {
      eventId: event.event_id,
      eventType: event.type,
      missionId: event.mission_id,
      eventTimestamp: event.timestamp,
      message: persistenceErrorMessage(error),
    };
    const existing = this.persistenceErrors.findIndex((entry) => entry.eventId === event.event_id);
    if (existing >= 0) this.persistenceErrors[existing] = diagnostic;
    else this.persistenceErrors.push(diagnostic);
    if (this.persistenceErrors.length > MAX_PERSISTENCE_DIAGNOSTICS) this.persistenceErrors.shift();
  }

  private clearPersistenceFailure(eventId: string): void {
    const index = this.persistenceErrors.findIndex((entry) => entry.eventId === eventId);
    if (index >= 0) this.persistenceErrors.splice(index, 1);
  }

  /** Await all pending event writes (so tests can assert durability). */
  async flush(): Promise<void> {
    await this.emitChain;
    if (this.pendingWrites.length === 0) return;

    const drain = this.drainPending();
    this.emitChain = drain.catch(() => undefined);
    await drain;
  }

  /** Recent persistence failures, oldest first. */
  persistenceDiagnostics(): MissionPersistenceDiagnostic[] {
    return this.persistenceErrors.map((diagnostic) => ({ ...diagnostic }));
  }

  private apply(e: OrchestrationEvent): void {
    if (!ORCHESTRATION_EVENT_TYPES.has(e.type)) return;
    switch (e.type) {
      case "mission.created": {
        const p = e.payload.mission as Mission;
        if (p) this.missions.set(p.mission_id, copyMission(p));
        break;
      }
      case "mission.updated": {
        const idm = e.payload.mission_id as string;
        const patch = e.payload.patch as Partial<Mission>;
        const m = this.missions.get(idm);
        if (m && patch) {
          this.missions.set(idm, { ...m, ...patch, updated_at: e.timestamp });
          this.recordCanonical(idm, patch.status, e.payload);
        }
        break;
      }
      case "mission.completed":
      case "mission.failed": {
        const idm = e.payload.mission_id as string;
        const m = this.missions.get(idm);
        if (m) {
          m.status = e.type === "mission.completed" ? "COMPLETE" : "FAILED";
          m.completed_at = e.timestamp;
          m.updated_at = e.timestamp;
          if (e.payload.failure_reason) m.failure_reason = e.payload.failure_reason as string;
        }
        break;
      }
      case "task.created": {
        const p = e.payload.task as OrchestrationTask;
        if (p) {
          this.tasks.set(p.task_id, copyTask(p));
          const mission = this.missions.get(p.mission_id);
          if (mission && !mission.task_ids.includes(p.task_id)) {
            this.missions.set(mission.mission_id, {
              ...mission,
              task_ids: [...mission.task_ids, p.task_id],
              updated_at: p.created_at,
            });
          }
        }
        break;
      }
      case "task.ready":
      case "task.started":
      case "task.completed":
      case "task.failed":
      case "task.retried":
      case "task.canceled": {
        const tid = e.payload.task_id as string;
        const status = e.payload.status as TaskStatus;
        const t = this.tasks.get(tid);
        if (t) {
          t.status = status;
          if (status === "RUNNING") t.started_at = e.timestamp;
          if (status === "SUCCEEDED" || status === "FAILED" || status === "CANCELED") t.completed_at = e.timestamp;
          if (e.payload.attempt !== undefined) t.attempt = e.payload.attempt as number;
          if (e.payload.assigned_execution_id !== undefined) {
            t.assigned_execution_id = e.payload.assigned_execution_id as string | null;
          }
          if (e.payload.failure_reason !== undefined) t.failure_reason = e.payload.failure_reason as string;
          this.tasks.set(tid, t);
        }
        break;
      }
      case "task.steered": {
        const tid = e.payload.task_id as string;
        const req = e.payload.request as string;
        const t = this.tasks.get(tid);
        if (t && req) {
          t.steer_requests.push(req);
          this.tasks.set(tid, t);
        }
        break;
      }
      case "task.authority_assigned": {
        const taskId = e.payload.task_id as string;
        const task = this.tasks.get(taskId);
        if (task) {
          task.mission_generation = e.payload.mission_generation as number;
          task.fencing_token = e.payload.fencing_token as number;
          if (e.payload.resumption_generation !== undefined) {
            task.resumption_generation = e.payload.resumption_generation as number;
          }
          if (e.payload.assigned_execution_id !== undefined) {
            task.assigned_execution_id = e.payload.assigned_execution_id as string;
          }
        }
        break;
      }
      case "execution.created":
      case "execution.started":
      case "execution.completed":
      case "execution.failed":
      case "execution.canceled": {
        if (e.payload.execution) {
          const ex = e.payload.execution as Execution;
          this.executions.set(ex.execution_id, copyExecution(ex));
          if (e.type === "execution.started") this.recordAuthoritativeExecutionStart(ex);
        } else {
          const xid = e.payload.execution_id as string;
          const status = e.payload.status as ExecutionStatus;
          const ex = this.executions.get(xid);
          if (ex) {
            ex.status = status;
            if (e.payload.exit_status !== undefined) ex.exit_status = e.payload.exit_status as string | null;
            if (e.payload.ended_at !== undefined) ex.ended_at = e.payload.ended_at as string | null;
            if (status === "RUNNING") ex.started_at = e.timestamp;
            this.executions.set(xid, ex);
          }
        }
        break;
      }
      case "execution.gate_evidence_published": {
        this.applyGateEvidencePublication(e.payload);
        break;
      }
      case "execution.late_result_rejected": {
        const execution = e.payload.execution as Execution | undefined;
        if (execution) {
          this.executions.set(execution.execution_id, copyExecution(execution));
          if (typeof e.payload.reason === "string" && LEGACY_AUTHORITY_LOSS.test(e.payload.reason))
            this.executionRejectionReasons.set(execution.execution_id, e.payload.reason);
        }
        break;
      }
      case "execution.orphaned":
      case "execution.reconciled": {
        const execution = e.payload.execution as Execution | undefined;
        if (execution) this.executions.set(execution.execution_id, copyExecution(execution));
        break;
      }
      case "finding.created": {
        const f = e.payload.finding as ReviewFinding;
        if (f) this.findings.set(f.finding_id, { ...f });
        break;
      }
      case "repository.wait": {
        const p = e.payload as {
          task_id: string;
          mission_id: string;
          repoId: string;
          holderMissionId: string;
          holderOwnerId: string;
        };
        this.repositoryWaits.set(p.task_id, {
          missionId: p.mission_id,
          repoId: p.repoId,
          holderMissionId: p.holderMissionId,
          holderOwnerId: p.holderOwnerId,
        });
        break;
      }
      case "repository.wait_cleared":
        this.repositoryWaits.delete(e.payload.task_id as string);
        break;
      case "finding.resolved": {
        const fid = e.payload.finding_id as string;
        const f = this.findings.get(fid);
        if (f) {
          f.status = "resolved";
          this.findings.set(fid, f);
        }
        break;
      }
      case "workspace.authorized":
      case "workspace.rebound": {
        const manifest = e.payload.manifest as WorkspaceManifest;
        if (manifest) this.workspaceManifests.set(manifest.missionId, copyWorkspaceManifest(manifest));
        break;
      }
      case "handoff.created":
      case "handoff.transitioned": {
        const handoff = e.payload.handoff as HandoffRecord | undefined;
        if (handoff?.id) this.handoffRecords.set(handoff.id, { ...handoff });
        break;
      }
      case "task.checkpointed": {
        const checkpoint = e.payload.checkpoint as TaskCheckpoint;
        if (checkpoint) this.recordTaskCheckpoint(checkpoint);
        break;
      }
      case "task.routing_decided": {
        const decision = decisionFromPayload(e);
        if (decision) this.routingDecisions.set(`${decision.taskId}|${decision.role}`, decision);
        // Observability only: it must not advance the mission revision, which fences resumption and settlement.
        return;
      }
      case "task.model_switched": {
        this.applyTaskModelSwitch(
          e.payload.task_id as string,
          e.payload.model as string | undefined,
          e.payload.resume_from_sha as string | undefined,
        );
        break;
      }
      case "failure.classified": {
        const classification = e.payload.classification as FailureClassification;
        if (classification) {
          this.failureClassifications.set(classification.classificationId, copyFailureClassification(classification));
        }
        break;
      }
      case "recovery.planned":
      case "recovery.started":
      case "recovery.succeeded":
      case "recovery.failed":
      case "recovery.exhausted": {
        const decision = e.payload.decision as RecoveryDecision;
        if (decision) this.recoveryDecisions.set(decision.recoveryId, { ...decision });
        const missionPatch = e.payload.mission_patch as Partial<Mission> | undefined;
        if (decision && missionPatch) {
          const mission = this.missions.get(decision.missionId);
          if (mission) {
            this.missions.set(decision.missionId, {
              ...mission,
              ...missionPatch,
            });
            this.recordCanonical(decision.missionId, missionPatch.status, e.payload);
          }
        }
        break;
      }
      case "task.superseded": {
        const supersession = e.payload.supersession as TaskSupersession;
        if (supersession) {
          this.taskSupersessions.set(supersession.supersessionId, copyTaskSupersession(supersession));
        }
        break;
      }
      case "evidence.invalidated": {
        const invalidation = e.payload.invalidation as EvidenceInvalidation;
        if (invalidation) {
          this.evidenceInvalidations.set(invalidation.invalidationId, copyEvidenceInvalidation(invalidation));
        }
        break;
      }
      case "github.link_recorded": {
        const link = e.payload.link as GithubLinkRecord | undefined;
        if (link?.linkId) this.githubLinks.set(link.linkId, structuredClone(link));
        break;
      }
      case "github.link_suggested": {
        const suggestion = e.payload.suggestion as GithubLinkSuggestion | undefined;
        if (suggestion?.suggestionId && !this.githubSuggestions.has(suggestion.suggestionId)) {
          this.githubSuggestions.set(suggestion.suggestionId, structuredClone(suggestion));
        }
        break;
      }
      case "github.suggestion_resolved": {
        const existing = this.githubSuggestions.get(String(e.payload.suggestionId));
        const resolution = e.payload.resolution;
        if (existing && (resolution === "confirmed" || resolution === "dismissed")) existing.state = resolution;
        break;
      }
      case "github.link_corrected": {
        const existing = this.githubLinks.get(String(e.payload.linkId));
        const patch = e.payload.patch as GithubLinkPatch | undefined;
        if (existing && patch) this.githubLinks.set(existing.linkId, applyGithubLinkPatch(existing, patch));
        break;
      }
      case "github.evidence_stale": {
        const signal = e.payload.signal as GithubStaleSignal | undefined;
        if (signal?.signalId) this.githubStaleSignals.set(signal.signalId, structuredClone(signal));
        break;
      }
      case "github.gate_decided": {
        const g = e.payload.gate as GithubGateDecision | undefined;
        if (g?.target) this.githubGates.set(g.target, structuredClone(g));
        break;
      }
      case "dag.projected": {
        const d = e.payload.projection as DagProjection | undefined;
        if (d?.missionId) this.dagProjections.set(d.missionId, structuredClone(d));
        break;
      }
      case "github.rereview_requested": {
        const request = e.payload.request as GithubRereviewRequest | undefined;
        if (request?.signalId) this.githubRereviews.set(request.signalId, structuredClone(request));
        break;
      }
      case "candidate.changed": {
        const candidate = e.payload.candidate as CandidateRevision;
        if (candidate) {
          try {
            const identity = this.assertCandidateIdentity(
              candidate.missionId,
              candidate.identity,
              candidate.identityHash,
            );
            if (candidate.reconstructedFrom) {
              // A reconstructed candidate (#360) is anchored to a preserved
              // checkpoint rather than to a SUCCEEDED authoritative execution —
              // the producing execution deliberately FAILED before publishing.
              // Validate the checkpoint trust anchor instead of the
              // SUCCEEDED-execution provenance (mirrors recordReconstructedCandidate).
              this.assertReconstructedCandidateProvenance(candidate.missionId, identity, candidate.reconstructedFrom);
            } else {
              this.assertCandidateProvenance(candidate.missionId, identity, candidate.taskId, candidate.executionId);
            }
            this.assertUnusedCandidateExecution(candidate.executionId);
            this.candidates.set(
              candidateKey(candidate.missionId, identity.repoId),
              copyCandidateRevision({ ...candidate, identity }),
            );
            this.candidateExecutionIds.add(candidate.executionId);
          } catch (error) {
            this.quarantineEvidence(candidate.missionId, error);
          }
        }
        break;
      }
      case "evidence.validation_recorded": {
        const evidence = e.payload.evidence as ValidationEvidence;
        if (evidence) {
          try {
            this.assertValidationEvidence(evidence);
            this.assertUnusedEvidenceExecution(evidence.executionId, this.validationEvidence.values());
            this.validationEvidence.set(evidence.evidenceId, copyValidationEvidence(evidence));
          } catch (error) {
            this.quarantineEvidence(evidence.missionId, error);
          }
        }
        break;
      }
      case "evidence.review_recorded": {
        const evidence = e.payload.evidence as ReviewEvidence;
        if (evidence) {
          try {
            this.assertReviewEvidence(evidence);
            this.assertUnusedEvidenceExecution(evidence.executionId, this.reviewEvidence.values());
            this.reviewEvidence.set(evidence.evidenceId, copyReviewEvidence(evidence));
          } catch (error) {
            this.quarantineEvidence(evidence.missionId, error);
          }
        }
        break;
      }
      case "lease.acquired":
      case "lease.renewed":
      case "lease.expired":
      case "lease.fenced": {
        const scope = e.payload.scope as "mission" | "repository";
        const transition = e.type.slice("lease.".length) as LeaseTransition;
        if (scope === "mission") {
          const lease = e.payload.lease as MissionLease;
          if (lease) {
            this.missionLeaseEpochs.set(lease.missionId, { ...lease });
            if (transition === "expired" || transition === "fenced") this.missionLeases.delete(lease.missionId);
            else this.missionLeases.set(lease.missionId, { ...lease });
          }
        } else if (scope === "repository") {
          const lease = e.payload.lease as RepositoryLease;
          if (lease) {
            this.repositoryLeaseEpochs.set(lease.repoId, { ...lease });
            if (transition === "expired" || transition === "fenced") this.repositoryLeases.delete(lease.repoId);
            else this.repositoryLeases.set(lease.repoId, { ...lease });
          }
        }
        // A compacted log folds superseded lease events into the one that
        // survives; each folded event still counted toward its mission's revision.
        const collapsed = e.payload.collapsed as Record<string, number> | undefined;
        if (collapsed) {
          for (const [collapsedMissionId, count] of Object.entries(collapsed)) {
            for (let folded = 0; folded < count; folded++) this.advanceMissionRevision(collapsedMissionId);
          }
        }
        break;
      }
      case "mission.resumed": {
        const resumption = e.payload.resumption as MissionResumption;
        if (resumption) {
          this.missionResumptions.push({ ...resumption });
          const selectedModel = e.payload.selectedModel as OperatorModelPin | undefined;
          const mission = this.missions.get(resumption.missionId);
          if (selectedModel && mission) {
            mission.operator_model_pin = { ...selectedModel };
            mission.operator_model_decided_at = selectedModel.set_at;
          }
        }
        break;
      }
      case "mission.stopped": {
        const stop = e.payload.stop as MissionStop;
        if (stop) this.missionStops.push(copyMissionStop(stop));
        break;
      }
      case "mission.scope_supplemented": {
        const supplement = e.payload.supplement as MissionScopeSupplement | undefined;
        if (supplement) this.scopeSupplements.push(structuredClone(supplement));
        break;
      }
      case "mission.disk_suspend_marked": {
        const episode = e.payload.episode as DiskSuspendEpisode | undefined;
        if (!episode) break;
        // A merge re-emits the full episode under the same id: replay upserts,
        // so the durable history is idempotent like the live projection.
        const at = this.diskSuspendEpisodes.findIndex((entry) => entry.episodeId === episode.episodeId);
        if (at >= 0) this.diskSuspendEpisodes[at] = structuredClone(episode);
        else this.diskSuspendEpisodes.push(structuredClone(episode));
        break;
      }
      case "mission.disk_suspend_resolved": {
        const resolved = e.payload as { episodeId?: string; missionId?: string; resolvedAt?: string };
        if (resolved.episodeId) {
          const episode = this.diskSuspendEpisodes.find((entry) => entry.episodeId === resolved.episodeId);
          if (episode) episode.resolvedAt = resolved.resolvedAt ?? new Date(0).toISOString();
        } else if (resolved.missionId) {
          // Resolve-any is a coarse operator fallback; newest open episode wins.
          const episode = [...this.diskSuspendEpisodes]
            .reverse()
            .find((entry) => entry.missionId === resolved.missionId && entry.resolvedAt === null);
          if (episode) episode.resolvedAt = resolved.resolvedAt ?? new Date(0).toISOString();
        }
        break;
      }
      case "spec.stage": {
        const stage = e.payload.stage as import("./specApproval.ts").SpecStageAttempt;
        if (stage) this.specStages.push({ ...stage });
        break;
      }
      case "plan.revision": {
        const record = e.payload.record as import("../plan/planRecords.ts").PlanRevisionRecord | undefined;
        if (record) this.planRevisions.push(structuredClone(record));
        break;
      }
      case "plan.policy": {
        const record = e.payload.record as import("../plan/planRecords.ts").PlanPolicyRecord | undefined;
        if (record) this.planPolicies.push(structuredClone(record));
        break;
      }
      case "plan.decision": {
        const record = e.payload.record as import("../plan/planRecords.ts").PlanDecisionRecord | undefined;
        if (record) this.planDecisions.push(structuredClone(record));
        break;
      }
      case "spec.revision": {
        const revision = e.payload.revision as import("./specApproval.ts").MissionSpecRevision;
        if (revision) this.specRevisions.set(revision.revisionId, structuredClone(revision));
        break;
      }
      case "spec.review": {
        const review = e.payload.review as import("./specApproval.ts").SpecReviewEvidence;
        if (review) this.specReviews.set(review.reviewId, structuredClone(review));
        break;
      }
      case "spec.approval": {
        const approval = e.payload.approval as import("./specApproval.ts").SpecApproval;
        if (approval) this.specApprovals.set(approval.missionId, structuredClone(approval));
        break;
      }
      case "spec.invalidation": {
        const invalidation = e.payload.invalidation as {
          missionId: string;
          approvalId: string;
          reason: string;
          fencingToken: number;
        };
        if (invalidation) this.specInvalidations.set(invalidation.missionId, invalidation);
        break;
      }
      case "spec.materialized": {
        const materialization = e.payload.materialization as {
          missionId: string;
          approvalId: string;
          semanticSpecHash: string;
          created: string[];
          reused: string[];
        };
        if (materialization) this.specMaterializations.push(materialization);
        break;
      }
    }
    this.advanceMissionRevision(e.mission_id);
  }

  /** Remember the canonical image a transition event carried, if it carried one. */
  private recordCanonical(
    missionId: string,
    status: MissionStatus | undefined,
    payload: Record<string, unknown>,
  ): void {
    if (!status) return;
    const canonicalState = payload.canonicalState;
    const version = payload.lifecycleSchemaVersion;
    if (typeof canonicalState !== "string" || typeof version !== "number") return;
    this.canonicalRecords.set(missionId, {
      status,
      canonicalState: canonicalState as CanonicalLifecycleState,
      lifecycleSchemaVersion: version,
    });
  }

  /**
   * The mission's canonical lifecycle state (R-LIFE). The recorded image wins
   * while it still describes the current status; otherwise (a journal from
   * before the field, or a status changed by a path that records none) it is
   * derived from the status. Derived values are never written back.
   */
  getCanonicalLifecycle(missionId: string): CanonicalLifecycle | undefined {
    const mission = this.missions.get(missionId);
    if (!mission) return undefined;
    const recorded = this.canonicalRecords.get(missionId);
    if (recorded && recorded.status === mission.status) {
      return { canonicalState: recorded.canonicalState, lifecycleSchemaVersion: recorded.lifecycleSchemaVersion };
    }
    return { canonicalState: toCanonical(mission.status), lifecycleSchemaVersion: LIFECYCLE_SCHEMA_VERSION };
  }

  private advanceMissionRevision(missionId: string): void {
    const mission = this.missions.get(missionId);
    if (!mission) return;
    mission.revision = (mission.revision ?? 0) + 1;
  }

  // ── Missions ────────────────────────────────────────────────────────────

  createMission(input: MissionCreateInput): Mission {
    const now = new Date().toISOString();
    const mission: Mission = {
      mission_id: input.mission_id ?? id("MSN"),
      revision: 0,
      title: input.title,
      goal: input.goal,
      user_request: input.user_request,
      repository: input.repository,
      base_ref: input.base_ref,
      constraints: input.constraints ?? [],
      acceptance_criteria: [],
      risk_profile: input.risk_profile,
      workflow_class: input.workflow_class,
      status: "NEW",
      created_at: now,
      updated_at: now,
      parent_session_id: input.parent_session_id ?? null,
      task_ids: [],
      artifact_refs: [],
      decision_refs: [],
      required_gates: [],
      failure_reason: null,
      completed_at: null,
    };
    this.missions.set(mission.mission_id, mission);
    this.emit("mission.created", mission.mission_id, {
      actor: "system",
      mission,
    });
    return copyMission(mission);
  }

  getMission(missionId: string): Mission | undefined {
    const m = this.missions.get(missionId);
    return m ? copyMission(m) : undefined;
  }

  listMissions(projectFilter?: (m: Mission) => boolean): Mission[] {
    const all = [...this.missions.values()];
    return (projectFilter ? all.filter(projectFilter) : all).map(copyMission);
  }

  transitionMission(
    missionId: string,
    to: MissionStatus,
    actorOrOptions: string | MissionTransitionOptions = "system",
    explicitOptions: MissionTransitionOptions = {},
  ): Mission {
    const m = this.missions.get(missionId);
    if (!m) throw new Error(`unknown mission ${missionId}`);
    const actor = typeof actorOrOptions === "string" ? actorOrOptions : "system";
    const options = validateMissionTransitionOptions(
      typeof actorOrOptions === "string" ? explicitOptions : actorOrOptions,
    );
    const repairRecoveryId = options.recoveryDecisionId;
    // Re-entering the current state is an idempotent no-op. Throwing here
    // ("illegal mission transition BLOCKED -> BLOCKED") turned an already
    // recorded outcome into an exception that lost the mission id for the
    // caller; writing it would open a spurious new blocked episode. Options
    // were validated above; a self-transition carrying a recovery decision
    // still goes through the full transition checks below. Like every other
    // read, the no-op hands out a copy, never the internal record.
    if (m.status === to && !repairRecoveryId) return copyMission(m);
    let repairDecision: RecoveryDecision | undefined;
    if (m.status === "BLOCKED" && to === "REPAIRING") {
      repairDecision = repairRecoveryId ? this.recoveryDecisions.get(repairRecoveryId) : undefined;
      if (!repairDecision) {
        throw new Error(
          `BLOCKED -> REPAIRING requires a durable repair recovery decision ID for mission ${missionId} ` +
            `(episode ${m.blocked_episode_id ?? "unrecorded"}); resume it with /mission resume ${missionId} ` +
            `or end it with /mission cancel ${missionId}`,
        );
      }
      // A probe normally only waits, but re-running a gate that died on a
      // provider failure is active work on the existing candidate.
      const probedTaskId = this.getFailureClassification(repairDecision.classificationId)?.taskId;
      const probesGate = ["validation", "review", "integration"].includes(this.getTask(probedTaskId ?? "")?.kind ?? "");
      if (
        repairDecision.missionId !== missionId ||
        ["STOP", "WAIT_FOR_REQUIREMENT", "PAUSE_FOR_PERSISTENCE"].includes(repairDecision.action) ||
        (repairDecision.action === "PROBE_AND_BACKOFF" && !probesGate)
      ) {
        throw new Error(`recovery ${repairRecoveryId} cannot enter active repair for mission ${missionId}`);
      }
      if (repairDecision.status !== "planned") {
        throw new Error(`repair recovery ${repairRecoveryId} must be planned, not ${repairDecision.status}`);
      }
      if (!m.blocked_episode_id || repairDecision.blockedEpisodeId !== m.blocked_episode_id) {
        throw new Error(`repair recovery ${repairRecoveryId} does not belong to the current blocked episode`);
      }
    }
    assertMissionTransition(m.status, to);
    const now = new Date().toISOString();
    const patch: Partial<Mission> = {
      status: to,
      updated_at: now,
      ...(to === "BLOCKED" ? { blocked_at: now, blocked_episode_id: id("BLK") } : {}),
    };
    // The canonical image rides on the transition event beside the actor and
    // timestamp; the persisted MissionStatus is unchanged.
    const lifecycle = { canonicalState: toCanonical(to), lifecycleSchemaVersion: LIFECYCLE_SCHEMA_VERSION };
    this.missions.set(missionId, { ...m, ...patch });
    this.canonicalRecords.set(missionId, { status: to, ...lifecycle });
    if (repairDecision) {
      const started: RecoveryDecision = {
        ...repairDecision,
        status: "started",
      };
      this.recoveryDecisions.set(started.recoveryId, started);
      this.emit(
        "recovery.started",
        missionId,
        {
          actor,
          decision: started,
          mission_id: missionId,
          mission_patch: patch,
          ...lifecycle,
        },
        now,
      );
    } else {
      this.emit("mission.updated", missionId, { actor, mission_id: missionId, patch, ...lifecycle }, now);
    }
    if (to === "BLOCKED" && this.missions.get(missionId)?.blocked_episode_id) {
      const blockerEpisodeId = this.missions.get(missionId)!.blocked_episode_id!;
      for (const classification of [...this.failureClassifications.values()].filter(
        (entry) => entry.missionId === missionId && !entry.blockerEpisodeId,
      )) {
        const associated = { ...classification, blockerEpisodeId };
        this.failureClassifications.set(associated.classificationId, associated);
        this.emit("failure.classified", missionId, { actor: "system", classification: associated }, now);
      }
    }
    return this.getMission(missionId)!;
  }

  updateMission(missionId: string, patch: MissionUpdatePatch, actor = "system"): Mission {
    const m = this.missions.get(missionId);
    if (!m) throw new Error(`unknown mission ${missionId}`);
    if (Object.hasOwn(patch, "status")) {
      throw new Error("mission status must be changed through transitionMission");
    }
    const safePatch = validateMissionUpdatePatch(patch);
    const now = new Date().toISOString();
    const next = { ...m, ...safePatch, updated_at: now };
    this.missions.set(missionId, next);
    this.emit("mission.updated", missionId, { actor, mission_id: missionId, patch: safePatch }, now);
    return this.getMission(missionId)!;
  }

  /**
   * Record an operator interrupt (pause) on the mission, synchronously and
   * durably. Idempotent; a terminal mission is left alone.
   */
  markOperatorPause(missionId: string): void {
    const mission = this.missions.get(missionId);
    if (!mission || mission.operator_paused_at || ["COMPLETE", "FAILED", "CANCELED"].includes(mission.status)) return;
    this.updateMission(missionId, { operator_paused_at: new Date().toISOString() }, "operator");
  }

  /** The operator resumed the mission: automatic recovery may act on it again. */
  clearOperatorPause(missionId: string): void {
    if (!this.missions.get(missionId)?.operator_paused_at) return;
    this.updateMission(missionId, { operator_paused_at: null }, "operator");
  }

  completeMission(missionId: string, options: MissionCompletionOptions, actor = "system"): Mission {
    const m = this.missions.get(missionId);
    if (!m) throw new Error(`unknown mission ${missionId}`);
    const currentResumptionGeneration = this.listMissionResumptions(missionId).at(-1)?.generation ?? 0;
    if (options.expectedResumptionGeneration !== currentResumptionGeneration) {
      throw new Error(
        `stale mission resumption at completion: expected ${options.expectedResumptionGeneration}, current ${currentResumptionGeneration}`,
      );
    }
    assertMissionTransition(m.status, "COMPLETE");
    this.missions.set(missionId, {
      ...m,
      status: "COMPLETE",
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    this.emit("mission.completed", missionId, { actor, mission_id: missionId });
    return this.getMission(missionId)!;
  }

  failMission(missionId: string, reason: string, actor = "system"): Mission {
    const m = this.missions.get(missionId);
    if (!m) throw new Error(`unknown mission ${missionId}`);
    this.missions.set(missionId, {
      ...m,
      status: "FAILED",
      failure_reason: reason,
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    this.emit("mission.failed", missionId, {
      actor,
      mission_id: missionId,
      failure_reason: reason,
    });
    return this.getMission(missionId)!;
  }

  addAcceptanceCriterion(missionId: string, criterion: string, evidence?: string, acceptanceId?: string): Mission {
    const m = this.missions.get(missionId);
    if (!m) throw new Error(`unknown mission ${missionId}`);
    const criterionId = acceptanceId ?? id("AC");
    if (m.acceptance_criteria.some((entry) => entry.acceptance_id === criterionId)) {
      throw new Error(`duplicate acceptance criterion ID ${criterionId}`);
    }
    const criteria = [
      ...m.acceptance_criteria,
      {
        acceptance_id: criterionId,
        criterion,
        status: "pending" as const,
        ...(evidence ? { evidence } : {}),
      },
    ];
    const next = {
      ...m,
      acceptance_criteria: criteria,
      updated_at: new Date().toISOString(),
    };
    this.missions.set(missionId, next);
    this.emit("mission.updated", missionId, {
      actor: "system",
      mission_id: missionId,
      patch: { acceptance_criteria: criteria },
    });
    return this.getMission(missionId)!;
  }

  setCriterionStatus(missionId: string, index: number, status: "passed" | "failed", evidence?: string): Mission {
    const m = this.missions.get(missionId);
    if (!m) throw new Error(`unknown mission ${missionId}`);
    const criteria = m.acceptance_criteria.map((c, i) =>
      i === index ? { ...c, status, ...(evidence ? { evidence } : {}) } : c,
    );
    const next = {
      ...m,
      acceptance_criteria: criteria,
      updated_at: new Date().toISOString(),
    };
    this.missions.set(missionId, next);
    this.emit("mission.updated", missionId, {
      actor: "system",
      mission_id: missionId,
      patch: { acceptance_criteria: criteria },
    });
    return this.getMission(missionId)!;
  }

  // ── Tasks ───────────────────────────────────────────────────────────────

  createTask(input: TaskCreateInput): OrchestrationTask {
    const now = new Date().toISOString();
    const authority = this.missionLeases.get(input.mission_id);
    const task: OrchestrationTask = {
      task_id: input.task_id ?? id("TSK"),
      mission_id: input.mission_id,
      kind: input.kind,
      role: input.role,
      objective: input.objective,
      depends_on: input.depends_on ?? [],
      status: "PENDING",
      priority: input.priority ?? 0,
      mutates_repo: input.mutates_repo ?? false,
      write_domains: input.write_domains ?? [],
      isolation: input.isolation ?? (input.mutates_repo ? "worktree" : "none"),
      execution_requirements: input.execution_requirements ?? {},
      assigned_execution_id: null,
      artifacts: [],
      attempt: 0,
      max_attempts: input.max_attempts ?? 3,
      failure_policy: input.failure_policy ?? "retry",
      created_at: now,
      started_at: null,
      completed_at: null,
      steer_requests: [],
      repo_id: input.repo_id,
      acceptance_ids: input.acceptance_ids ? [...input.acceptance_ids] : [],
      deliverables: input.deliverables ? [...input.deliverables] : [],
      execution_budget_ms: input.execution_budget_ms,
      checkpoint_policy: input.checkpoint_policy ? { ...input.checkpoint_policy } : undefined,
      required_output_artifacts: input.required_output_artifacts ? [...input.required_output_artifacts] : [],
      candidate_generation: input.candidate_generation ?? 0,
      mission_generation: input.mission_generation ?? authority?.generation ?? 0,
      resumption_generation:
        input.resumption_generation ??
        authority?.resumptionGeneration ??
        this.listMissionResumptions(input.mission_id).at(-1)?.generation ??
        0,
      fencing_token: input.fencing_token ?? authority?.fencingToken ?? 0,
      recovery_authority: input.recovery_authority ? { ...input.recovery_authority } : undefined,
      repair_base_candidate_sha: input.repair_base_candidate_sha,
      replacement_spec_fingerprint: input.replacement_spec_fingerprint,
    };
    this.tasks.set(task.task_id, task);
    const mission = this.missions.get(input.mission_id);
    if (mission) {
      this.missions.set(mission.mission_id, {
        ...mission,
        task_ids: [...mission.task_ids, task.task_id],
        updated_at: now,
      });
    }
    this.emit("task.created", input.mission_id, { actor: "system", task });
    return copyTask(task);
  }

  getTask(taskId: string): OrchestrationTask | undefined {
    const t = this.tasks.get(taskId);
    return t ? copyTask(t) : undefined;
  }

  assignTaskAuthority(taskId: string, lease: MissionLease): OrchestrationTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`unknown task ${taskId}`);
    if (task.mission_id !== lease.missionId) throw new Error(`lease mission does not match task ${taskId}`);
    task.mission_generation = lease.generation;
    task.resumption_generation = lease.resumptionGeneration ?? 0;
    task.fencing_token = lease.fencingToken;
    this.emit("task.authority_assigned", task.mission_id, {
      actor: "system",
      task_id: taskId,
      mission_generation: lease.generation,
      resumption_generation: lease.resumptionGeneration ?? 0,
      fencing_token: lease.fencingToken,
    });
    return copyTask(task);
  }

  assignTaskExecution(taskId: string, executionId: string): OrchestrationTask {
    const task = this.tasks.get(taskId);
    const execution = this.executions.get(executionId);
    if (!task || !execution || execution.task_id !== taskId || execution.mission_id !== task.mission_id)
      throw new Error(`execution ${executionId} does not belong to task ${taskId}`);
    if (task.assigned_execution_id && task.assigned_execution_id !== executionId) {
      const assigned = this.executions.get(task.assigned_execution_id);
      if (assigned && !["SUCCEEDED", "FAILED", "CANCELED"].includes(assigned.status))
        throw new Error(`task ${taskId} already has an active assigned execution`);
    }
    task.assigned_execution_id = executionId;
    this.emit("task.authority_assigned", task.mission_id, {
      actor: "system",
      task_id: taskId,
      mission_generation: task.mission_generation,
      resumption_generation: task.resumption_generation,
      fencing_token: task.fencing_token,
      assigned_execution_id: executionId,
    });
    return copyTask(task);
  }

  listTasks(missionId?: string): OrchestrationTask[] {
    return [...this.tasks.values()].filter((t) => (missionId ? t.mission_id === missionId : true)).map(copyTask);
  }

  transitionTask(
    taskId: string,
    to: TaskStatus,
    actor = "system",
    metadata: TaskTransitionMetadata = {},
  ): OrchestrationTask {
    const t = this.tasks.get(taskId);
    if (!t) throw new Error(`unknown task ${taskId}`);
    if (Object.hasOwn(metadata, "status")) {
      throw new Error("task status must be changed through transitionTask");
    }
    const extra = validateTaskTransitionMetadata(metadata);
    assertTaskTransition(t.status, to);
    const type =
      to === "READY"
        ? "task.ready"
        : to === "RUNNING"
          ? "task.started"
          : to === "SUCCEEDED"
            ? "task.completed"
            : to === "FAILED"
              ? "task.failed"
              : to === "RETRYING"
                ? "task.retried"
                : "task.canceled";
    const event = this.emit(type, t.mission_id, {
      actor,
      task_id: taskId,
      status: to,
      ...extra,
    });
    const now = event.timestamp;
    const next: OrchestrationTask = {
      ...t,
      status: to,
      ...(to === "RUNNING" ? { started_at: now } : {}),
      ...(to === "SUCCEEDED" || to === "FAILED" || to === "CANCELED" ? { completed_at: now } : {}),
      ...extra,
    };
    this.tasks.set(taskId, next);
    return this.getTask(taskId)!;
  }

  steerTask(taskId: string, request: string, actor = "system"): OrchestrationTask {
    const t = this.tasks.get(taskId);
    if (!t) throw new Error(`unknown task ${taskId}`);
    if (TERMINAL_TASK_STATUSES.has(t.status)) {
      throw new Error(`terminal task ${taskId} is immutable`);
    }
    const next = { ...t, steer_requests: [...t.steer_requests, request] };
    this.tasks.set(taskId, next);
    this.emit("task.steered", t.mission_id, {
      actor,
      task_id: taskId,
      request,
    });
    return this.getTask(taskId)!;
  }

  // ── Executions ──────────────────────────────────────────────────────────

  createExecution(input: {
    task_id: string;
    backend: Execution["backend"];
    mission_id: string;
    session_id?: string | null;
    pid?: number | null;
    worktree?: string | null;
    model?: string | null;
    thinking_level?: string | null;
    mission_generation?: number;
    resumption_generation?: number;
    fencing_token?: number;
    checkpoint_id?: string;
    repo_id?: string;
    base_sha?: string;
    candidate_generation?: number;
  }): Execution {
    const task = this.tasks.get(input.task_id);
    const ex: Execution = {
      execution_id: id("EXC"),
      task_id: input.task_id,
      mission_id: input.mission_id,
      backend: input.backend,
      session_id: input.session_id ?? null,
      pid: input.pid ?? null,
      worktree: input.worktree ?? null,
      model: input.model ?? null,
      thinking_level: input.thinking_level ?? null,
      started_at: null,
      ended_at: null,
      exit_status: null,
      usage: {},
      logs: [],
      artifact_refs: [],
      status: "PENDING",
      mission_generation: input.mission_generation ?? task?.mission_generation ?? 0,
      resumption_generation: input.resumption_generation ?? task?.resumption_generation ?? 0,
      fencing_token: input.fencing_token ?? task?.fencing_token ?? 0,
      checkpoint_id: input.checkpoint_id,
      repo_id: input.repo_id,
      base_sha: input.base_sha,
      candidate_generation: input.candidate_generation ?? task?.candidate_generation ?? 0,
    };
    this.executions.set(ex.execution_id, ex);
    this.emit("execution.created", input.mission_id, {
      actor: "system",
      execution: ex,
    });
    // No parent attempt is recorded on an execution, so no spawn edge (nothing is guessed).
    if (this.lineageAgentExecution(ex)) {
      this.lineageDo((l) => {
        // The logical agent is the task; its label (the task's role) and running state are set once.
        // A later attempt only revives it if it had ended.
        const known = this.lineageAgents.get(ex.task_id);
        l.workerSpawned({
          agent: ex.task_id,
          attempt: ex.execution_id,
          session: ex.session_id,
          missionId: ex.mission_id,
          taskId: ex.task_id,
          role: task?.role ?? null,
          model: ex.model,
          upsertAgent: known === undefined,
          transition: `created:${ex.execution_id}`,
        });
        if (known === "ended") {
          l.agentState(
            { agent: ex.task_id, missionId: ex.mission_id, taskId: ex.task_id },
            "running",
            `resume:${ex.execution_id}`,
          );
        }
        this.lineageAgents.set(ex.task_id, "live");
      });
    }
    return copyExecution(ex);
  }

  setExecutionStatus(executionId: string, status: ExecutionStatus, extra: Partial<Execution> = {}): Execution {
    const ex = this.executions.get(executionId);
    if (!ex) throw new Error(`unknown execution ${executionId}`);
    const now = new Date().toISOString();
    const next: Execution = {
      ...ex,
      ...extra,
      status,
      ...(status === "RUNNING" ? { started_at: now } : {}),
      ...(status === "SUCCEEDED" || status === "FAILED" || status === "CANCELED" ? { ended_at: now } : {}),
    };
    this.executions.set(executionId, next);
    if (status === "RUNNING") this.recordAuthoritativeExecutionStart(next);
    const type =
      status === "RUNNING"
        ? "execution.started"
        : status === "SUCCEEDED"
          ? "execution.completed"
          : status === "FAILED"
            ? "execution.failed"
            : "execution.canceled";
    this.emit(type, ex.mission_id, { actor: "system", execution: next });
    if (this.lineageAgentExecution(next)) {
      this.lineageSessionChange(next, ex.session_id, next.session_id, now);
      this.acknowledgeObservedHandoffs(next, ex.session_id, next.session_id);
      if (status === "RUNNING") {
        this.lineageDo((l) =>
          l.attemptState(
            { attempt: next.execution_id, agent: next.task_id, missionId: next.mission_id, taskId: next.task_id },
            "running",
            "start",
            undefined,
            now,
          ),
        );
      } else if (status === "SUCCEEDED") this.lineageAttemptEnded(next, "done");
      else if (status === "FAILED") this.lineageAttemptEnded(next, "failed");
      else if (status === "CANCELED") this.lineageAttemptEnded(next, "cancelled");
    }
    return this.getExecution(executionId)!;
  }

  /** Atomically settle one current execution and publish its candidate-bound gate evidence. */
  publishGateEvidenceIfAuthoritative(input: GateEvidencePublication): Promise<Execution> {
    const publish = this.emitChain.then(async () => {
      await this.drainPending();
      this.assertExecutionAuthoritative(input.executionId);
      const current = this.executions.get(input.executionId)!;
      const task = this.tasks.get(current.task_id)!;
      const now = new Date().toISOString();
      const identity = this.assertCandidateIdentity(
        current.mission_id,
        input.identity,
        hashCandidateEvidenceIdentity(input.identity),
      );
      const identityHash = hashCandidateEvidenceIdentity(identity);
      const execution: Execution = {
        ...current,
        status: "SUCCEEDED",
        ended_at: now,
        exit_status: input.exitStatus,
        artifact_refs: [...input.artifactRefs],
        usage: structuredClone(input.usage),
        // P4 provenance: settle the record to the model that actually served
        // (the requested model seeded at creation is the fallback when absent).
        ...(input.model ? { model: input.model } : {}),
        ...(input.recoveredMerged?.length ? { recovered_merged: [...input.recoveredMerged] } : {}),
        ...(input.reviewedRecovered?.length ? { reviewed_recovered: [...input.reviewedRecovered] } : {}),
      };
      // A gate publication over the SAME content keeps a reconstruction origin
      // (#360): the marker records where the candidate content came from, and
      // re-affirming evidence does not change that origin. The marker rides on
      // the publication payload, so replay reproduces the same state.
      const originPrior = this.candidates.get(candidateKey(current.mission_id, identity.repoId));
      const carriedOrigin =
        originPrior && originPrior.identityHash === identityHash ? originPrior.reconstructedFrom : undefined;
      const candidate: CandidateRevision = {
        missionId: current.mission_id,
        taskId: task.task_id,
        executionId: current.execution_id,
        identity,
        identityHash,
        reason: input.reason.trim() || "candidate changed",
        recordedAt: now,
        ...(carriedOrigin ? { reconstructedFrom: carriedOrigin } : {}),
      };
      const evidenceRecordedAt = this.freshEvidenceTimestamp({
        missionId: current.mission_id,
        identityHash,
        recordedAt: now,
      });
      const validationEvidence = input.validationEvidence
        ? copyValidationEvidence({
            ...input.validationEvidence,
            identity,
            identityHash,
            recordedAt: evidenceRecordedAt,
          })
        : undefined;
      const reviewEvidence = input.reviewEvidence
        ? copyReviewEvidence({
            ...input.reviewEvidence,
            identity,
            identityHash,
            recordedAt: evidenceRecordedAt,
          })
        : undefined;
      const prior = this.candidates.get(candidateKey(current.mission_id, identity.repoId));
      const invalidation =
        prior && prior.identityHash !== identityHash
          ? {
              invalidationId: id("EI"),
              missionId: current.mission_id,
              identity: prior.identity,
              reason: input.reason.trim() || "candidate changed",
              invalidatedAt: now,
              scope: "all" as const,
            }
          : undefined;
      const payload = structuredClone({
        actor: "system",
        execution,
        candidate,
        ...(validationEvidence ? { validationEvidence } : {}),
        ...(reviewEvidence ? { reviewEvidence } : {}),
        ...(invalidation ? { invalidation } : {}),
      });
      this.assertGateEvidencePublication(payload);
      const event: OrchestrationEvent = {
        event_id: id("oevt"),
        mission_id: current.mission_id,
        timestamp: now,
        type: "execution.gate_evidence_published",
        actor: "system",
        payload,
      };
      let authorityError: unknown;
      let appended: StoredEvent | undefined;
      try {
        appended = await this.backend.appendConditionally(
          {
            event_id: event.event_id,
            timestamp: event.timestamp,
            type: event.type,
            project_id: null,
            run_id: event.mission_id,
            worker_id: null,
            payload,
          },
          () => {
            try {
              this.assertExecutionAuthoritative(input.executionId);
              return true;
            } catch (error) {
              authorityError = error;
              return false;
            }
          },
          () => this.apply(event),
        );
      } catch (error) {
        if (!authorityError) this.recordPersistenceFailure(event, error);
        throw error;
      }
      if (!appended) throw authorityError ?? new Error("gate evidence authority changed before publication");
      this.clearPersistenceFailure(event.event_id);
      this.lineageAttemptEnded(execution, "done");
      return this.getExecution(input.executionId)!;
    });
    this.emitChain = publish.then(
      () => undefined,
      () => undefined,
    );
    return publish;
  }

  private assertGateEvidencePublication(payload: Record<string, unknown>): void {
    const execution = payload.execution as Execution;
    const candidate = payload.candidate as CandidateRevision;
    const validationEvidence = payload.validationEvidence as ValidationEvidence | undefined;
    const reviewEvidence = payload.reviewEvidence as ReviewEvidence | undefined;
    const current = this.executions.get(execution.execution_id);
    const task = current ? this.tasks.get(current.task_id) : undefined;
    if (!current || !task || current.status !== "RUNNING") {
      throw new Error("gate evidence execution is not currently authoritative");
    }
    this.assertExecutionAuthoritative(current.execution_id);
    const immutableMismatches = [
      current.task_id !== execution.task_id ? "task" : null,
      current.mission_id !== execution.mission_id ? "mission" : null,
      current.backend !== execution.backend ? "backend" : null,
      current.mission_generation !== execution.mission_generation ? "mission generation" : null,
      current.resumption_generation !== execution.resumption_generation ? "resumption generation" : null,
      current.candidate_generation !== execution.candidate_generation ? "candidate generation" : null,
      current.fencing_token !== execution.fencing_token ? "fencing token" : null,
    ].filter((value): value is string => value !== null);
    if (immutableMismatches.length > 0) {
      throw new Error(`gate evidence execution identity mismatch: ${immutableMismatches.join(", ")}`);
    }
    const identity = this.assertCandidateIdentity(candidate.missionId, candidate.identity, candidate.identityHash);
    this.assertSettledExecutionIdentity(task, execution, identity);
    if (
      candidate.missionId !== execution.mission_id ||
      candidate.taskId !== task.task_id ||
      candidate.executionId !== execution.execution_id ||
      task.repo_id !== identity.repoId ||
      execution.repo_id !== identity.repoId ||
      execution.base_sha !== identity.baseSha
    ) {
      throw new Error("gate evidence candidate provenance mismatch");
    }
    this.assertUnusedCandidateExecution(execution.execution_id);
    if (validationEvidence) {
      if (execution.backend !== "validation") throw new Error("validation evidence backend mismatch");
      this.assertGateEvidenceRecord(validationEvidence, candidate, execution, task);
      if (
        !validationEvidence.command.trim() ||
        !validationEvidence.profile.trim() ||
        !Number.isInteger(validationEvidence.exitCode)
      )
        throw new Error("malformed validation evidence");
      validateAcceptanceResults(validationEvidence.acceptanceResults, identity.acceptanceIds);
      this.assertUnusedEvidenceExecution(execution.execution_id, this.validationEvidence.values());
    }
    if (reviewEvidence) {
      if (execution.backend !== "review") throw new Error("review evidence backend mismatch");
      this.assertGateEvidenceRecord(reviewEvidence, candidate, execution, task);
      if (!reviewEvidence.reviewerSessionId.trim() || !reviewEvidence.model.trim() || !reviewEvidence.provider.trim())
        throw new Error("malformed review evidence identity");
      if (
        !Array.isArray(reviewEvidence.findings) ||
        reviewEvidence.findings.some((finding) => !finding.summary?.trim())
      )
        throw new Error("malformed review findings");
      validateAcceptanceResults(reviewEvidence.acceptanceResults, identity.acceptanceIds);
      this.assertUnusedEvidenceExecution(execution.execution_id, this.reviewEvidence.values());
    }
  }

  private assertGateEvidenceRecord(
    evidence: ValidationEvidence | ReviewEvidence,
    candidate: CandidateRevision,
    execution: Execution,
    task: OrchestrationTask,
  ): void {
    if (
      evidence.missionId !== candidate.missionId ||
      evidence.taskId !== task.task_id ||
      evidence.executionId !== execution.execution_id ||
      evidence.identityHash !== candidate.identityHash ||
      hashCandidateEvidenceIdentity(evidence.identity) !== candidate.identityHash
    ) {
      throw new Error("gate evidence provenance mismatch");
    }
  }

  private applyGateEvidencePublication(payload: Record<string, unknown>): void {
    try {
      this.assertGateEvidencePublication(payload);
      const execution = payload.execution as Execution;
      const candidate = payload.candidate as CandidateRevision;
      const invalidation = payload.invalidation as EvidenceInvalidation | undefined;
      const validationEvidence = payload.validationEvidence as ValidationEvidence | undefined;
      const reviewEvidence = payload.reviewEvidence as ReviewEvidence | undefined;
      this.executions.set(execution.execution_id, copyExecution(execution));
      if (invalidation)
        this.evidenceInvalidations.set(invalidation.invalidationId, copyEvidenceInvalidation(invalidation));
      this.candidates.set(
        candidateKey(candidate.missionId, candidate.identity.repoId),
        copyCandidateRevision(candidate),
      );
      this.candidateExecutionIds.add(candidate.executionId);
      if (validationEvidence)
        this.validationEvidence.set(validationEvidence.evidenceId, copyValidationEvidence(validationEvidence));
      if (reviewEvidence) this.reviewEvidence.set(reviewEvidence.evidenceId, copyReviewEvidence(reviewEvidence));
    } catch (error) {
      const execution = payload.execution as Execution | undefined;
      this.quarantineEvidence(execution?.mission_id ?? "unknown", error);
    }
  }

  getExecution(executionId: string): Execution | undefined {
    const ex = this.executions.get(executionId);
    return ex ? copyExecution(ex) : undefined;
  }

  listExecutions(missionId?: string, taskId?: string): Execution[] {
    return [...this.executions.values()]
      .filter((e) => (missionId ? e.mission_id === missionId : true))
      .filter((e) => (taskId ? e.task_id === taskId : true))
      .map(copyExecution);
  }

  executionAuthoritativeStartOrder(executionId: string): number | undefined {
    return this.authoritativeExecutionStartOrder.get(executionId);
  }

  private recordAuthoritativeExecutionStart(execution: Execution): void {
    if (this.authoritativeExecutionStartOrder.has(execution.execution_id)) return;
    const task = this.tasks.get(execution.task_id);
    if (
      !task ||
      task.mission_id !== execution.mission_id ||
      task.assigned_execution_id !== execution.execution_id ||
      task.mission_generation !== execution.mission_generation ||
      task.resumption_generation !== execution.resumption_generation ||
      task.candidate_generation !== execution.candidate_generation ||
      task.fencing_token !== execution.fencing_token
    )
      return;
    this.authoritativeExecutionStartOrder.set(execution.execution_id, ++this.executionStartSequence);
  }

  /**
   * Assert that an execution still owns its result/mutation epoch.
   *
   * Execution status is the broker-local revocation fence: once timeout or
   * cancellation settles it, continuations from the backend may be observed
   * as evidence but can no longer publish artifacts, findings, checkpoints,
   * candidate state, or handoffs. Generation fields additionally prevent an
   * older execution from writing through a reassigned task.
   */
  assertExecutionAuthoritative(executionId: string): Execution {
    const execution = this.executions.get(executionId);
    if (!execution) throw new Error(`unknown execution ${executionId}`);
    if (execution.status !== "RUNNING") {
      throw new Error(`execution ${executionId} is no longer authoritative (${execution.status})`);
    }
    const task = this.tasks.get(execution.task_id);
    if (!task) throw new Error(`unknown task ${execution.task_id}`);
    const mismatches = [
      task.mission_generation !== execution.mission_generation ? "mission generation" : null,
      task.resumption_generation !== execution.resumption_generation ? "resumption generation" : null,
      execution.resumption_generation !== (this.listMissionResumptions(execution.mission_id).at(-1)?.generation ?? 0)
        ? "current resumption generation"
        : null,
      task.candidate_generation !== execution.candidate_generation ? "candidate generation" : null,
      task.fencing_token !== execution.fencing_token ? "fencing token" : null,
      task.assigned_execution_id && task.assigned_execution_id !== executionId ? "assigned execution" : null,
    ].filter((value): value is string => value !== null);
    if (mismatches.length > 0) {
      throw new Error(`stale execution identity for ${executionId}: ${mismatches.join(", ")}`);
    }
    return copyExecution(execution);
  }

  rejectLateExecution(executionId: string, reason: string, evidence?: Record<string, unknown>): Execution {
    const execution = this.executions.get(executionId);
    if (!execution) throw new Error(`unknown execution ${executionId}`);
    // A late observation is append-only evidence. Never rewrite an already
    // terminal timeout/cancellation outcome with whatever the stale backend
    // happened to return later.
    const rejected: Execution =
      execution.status === "RUNNING"
        ? {
            ...execution,
            status: "CANCELED",
            exit_status: `late_result_rejected:${reason}`,
            ended_at: new Date().toISOString(),
          }
        : execution;
    if (execution.status === "RUNNING") this.executions.set(executionId, rejected);
    if (LEGACY_AUTHORITY_LOSS.test(reason)) this.executionRejectionReasons.set(executionId, reason);
    this.emit("execution.late_result_rejected", execution.mission_id, {
      actor: "system",
      execution: rejected,
      reason,
      ...(evidence ? { evidence } : {}),
    });
    return copyExecution(rejected);
  }

  /**
   * Fence executions that survived their controller episode before recovery
   * can dispatch replacement work. The orphan marker is durable first; replay
   * then observes either the still-live orphan or its terminal reconciliation.
   */
  reconcileOrphanedExecutions(missionId: string): Execution[] {
    const reconciled: Execution[] = [];
    for (const execution of this.listExecutions(missionId).filter((entry) => entry.status === "RUNNING")) {
      this.emit("execution.orphaned", missionId, {
        actor: "system",
        execution,
        reason: "blocked mission recovery fenced prior controller execution",
      });
      const terminal: Execution = {
        ...execution,
        status: "CANCELED",
        exit_status: "orphaned_execution_reconciled",
        ended_at: new Date().toISOString(),
      };
      this.executions.set(execution.execution_id, terminal);
      this.emit("execution.reconciled", missionId, {
        actor: "system",
        execution: terminal,
        reason: "prior execution fenced before replacement dispatch",
      });
      this.lineageAttemptEnded(terminal, "cancelled", "orphaned execution reconciled");
      const task = this.tasks.get(execution.task_id);
      if (task?.status === "RUNNING" && task.assigned_execution_id === execution.execution_id) {
        this.transitionTask(task.task_id, "RETRYING", "system", {
          failure_reason: "orphaned execution fenced during mission recovery",
        });
        this.transitionTask(task.task_id, "READY");
      }
      reconciled.push(copyExecution(terminal));
    }
    return reconciled;
  }

  /**
   * Re-queue tasks left in RETRYING back to READY so mission recovery re-runs
   * the SAME task instead of advancing the phase. This is the companion to a
   * resumable controller-disconnect cancel, which leaves the task RETRYING (not
   * terminally CANCELED). Idempotent: tasks not in RETRYING are untouched, and a
   * terminally CANCELED task is never resurrected.
   * @returns the number of tasks re-queued.
   */
  requeueResumableTasks(missionId: string): number {
    let requeued = 0;
    for (const task of this.listTasks(missionId)) {
      if (task.status === "RETRYING") {
        this.transitionTask(task.task_id, "READY", "system", {
          failure_reason: "resumable task re-queued after controller-disconnect recovery",
        });
        requeued += 1;
      }
    }
    return requeued;
  }

  /** Legacy canceled implementations need positive, execution-bound ownership-loss evidence. */
  legacyCanceledRecovery(missionId: string): { recoverableTaskIds: string[]; ambiguousTaskIds: string[] } {
    const mission = this.getMission(missionId);
    const result = { recoverableTaskIds: [] as string[], ambiguousTaskIds: [] as string[] };
    if (
      !mission ||
      mission.operator_paused_at ||
      ["COMPLETE", "FAILED", "CANCELED", "CANCELING", "WAITING_FOR_USER"].includes(mission.status)
    )
      return result;
    const generation = this.listMissionResumptions(missionId).at(-1)?.generation ?? 0;
    if (
      this.listRecoveryDecisions(missionId).some(
        (decision) =>
          decision.action === "WAIT_FOR_REQUIREMENT" &&
          (decision.resumptionGeneration ?? 0) === generation &&
          ["planned", "started"].includes(decision.status),
      )
    )
      return result;
    for (const task of this.listTasks(missionId)) {
      if (
        task.status !== "CANCELED" ||
        task.kind !== "agent" ||
        task.role !== "implementer" ||
        this.listTaskSupersessions(missionId).some((lineage) => lineage.failedTaskId === task.task_id)
      )
        continue;
      const proven = this.legacyTaskCancellationWasAuthorityLoss(task.task_id);
      (proven ? result.recoverableTaskIds : result.ambiguousTaskIds).push(task.task_id);
    }
    return result;
  }

  /** Read-only origin proof retained after supersession; never grants permission to revive a task. */
  legacyTaskCancellationWasAuthorityLoss(taskId: string): boolean {
    const task = this.getTask(taskId);
    if (!task || task.status !== "CANCELED" || task.kind !== "agent" || task.role !== "implementer") return false;
    const execution = task.assigned_execution_id ? this.getExecution(task.assigned_execution_id) : undefined;
    const reason = execution
      ? (this.executionRejectionReasons.get(execution.execution_id) ??
        this.listFailureClassifications(task.mission_id).find(
          (classification) =>
            classification.category === "ORPHANED_EXECUTION" &&
            classification.executionId === execution.execution_id &&
            classification.taskId === task.task_id &&
            LEGACY_AUTHORITY_LOSS.test(classification.summary),
        )?.summary ??
        execution.exit_status ??
        "")
      : "";
    const ownershipLoss = LEGACY_AUTHORITY_LOSS.test(reason);
    return (
      this.listMissionStops(task.mission_id).length > 0 &&
      execution?.status === "CANCELED" &&
      execution.task_id === task.task_id &&
      execution.mission_id === task.mission_id &&
      ownershipLoss &&
      task.steer_requests.length === 0 &&
      !/operator|user|constraint|canceled by caller/i.test(task.failure_reason ?? "")
    );
  }

  /** Append inert late evidence and keep append failures visible in persistenceDiagnostics(). */
  async recordLateExecution(executionId: string, reason: string, evidence: LateExecutionEvidence): Promise<boolean> {
    this.rejectLateExecution(executionId, reason, evidence);
    try {
      await this.flush();
      return true;
    } catch {
      // drainPending records the exact failed event for operator diagnostics.
      return false;
    }
  }

  // ── Findings ────────────────────────────────────────────────────────────

  /**
   * Record a lane coordination event on the mission stream (actor=system).
   * All lane events are mission-scoped; lane.stale_taken uses the dead
   * holder's missionId from the claim. Informational — no in-memory state is
   * rebuilt on replay.
   */
  recordLaneEvent(
    type: "lane.acquired" | "lane.released" | "lane.wait" | "lane.stale_taken" | "lane.index_corrupt",
    missionId: string,
    payload: Record<string, unknown>,
  ): void {
    this.emit(type, missionId, { actor: "system", ...payload });
  }

  /** Durably record that a task waits for a repository lease held by another mission. */
  setRepositoryWait(taskId: string, wait: Omit<RepositoryWait, "missionId">): void {
    const mission = this.tasks.get(taskId)?.mission_id;
    if (!mission) return;
    const current = this.repositoryWaits.get(taskId);
    if (current && current.holderMissionId === wait.holderMissionId && current.repoId === wait.repoId) return;
    this.apply(
      this.emit("repository.wait", mission, { actor: "system", task_id: taskId, ...wait, mission_id: mission }),
    );
  }

  clearRepositoryWait(taskId: string): void {
    const current = this.repositoryWaits.get(taskId);
    if (!current) return;
    this.apply(this.emit("repository.wait_cleared", current.missionId, { actor: "system", task_id: taskId }));
  }

  listRepositoryWaits(missionId: string): Array<RepositoryWait & { taskId: string }> {
    return [...this.repositoryWaits.entries()]
      .filter(([, wait]) => wait.missionId === missionId)
      .map(([taskId, wait]) => ({ taskId, ...wait }));
  }

  getRepositoryWait(taskId: string): RepositoryWait | undefined {
    return this.repositoryWaits.get(taskId);
  }

  addFinding(finding: Omit<ReviewFinding, "finding_id" | "status" | "created_at">): ReviewFinding {
    const f: ReviewFinding = {
      ...finding,
      finding_id: id("F"),
      status: "open",
      created_at: new Date().toISOString(),
    };
    this.findings.set(f.finding_id, f);
    this.emit("finding.created", finding.mission_id, {
      actor: "agent",
      finding: f,
    });
    return { ...f };
  }

  resolveFinding(findingId: string): void {
    const f = this.findings.get(findingId);
    if (!f) return;
    f.status = "resolved";
    this.emit("finding.resolved", f.mission_id, {
      actor: "system",
      finding_id: findingId,
    });
  }

  listFindings(missionId?: string): ReviewFinding[] {
    return [...this.findings.values()]
      .filter((f) => (missionId ? f.mission_id === missionId : true))
      .map((f) => ({ ...f }));
  }

  /**
   * Persist a typed, validated handoff record. The input is validated with
   * `validateHandoffRecord`; invalid input throws a `HandoffRecordError` carrying
   * the field-level errors. Records are stored by their stable id and are the
   * durable substrate for phase-boundary handoffs and resume (spec: typed
   * handoffs).
   */
  addHandoffRecord(record: unknown): HandoffRecord {
    const result = validateHandoffRecord(record);
    if (!result.ok) {
      throw new HandoffRecordError(result.errors);
    }
    // A new record starts unverified and unfenced: only verifyHandoff / fenceHandoffSource may stamp these.
    delete result.record.verifiedAt;
    delete result.record.sourceFencedAt;
    this.handoffRecords.set(result.record.id, { ...result.record });
    this.emit("handoff.created", result.record.missionId, {
      actor: "system",
      handoff: { ...result.record },
    });
    this.lineageHandoff(result.record);
    return { ...result.record };
  }

  /**
   * Create and persist a HandoffRecord carrying an immutable checkpoint reference
   * set. Builds the refs from the raw inputs (full 40-hex checkpoint + source
   * SHAs and artifact ref/hash pairs) via `buildCheckpointRefs`, attaches them to
   * the record (setting `checkpointSha`) via `attachCheckpointRefs`, and stores
   * it. Throws a `HandoffRecordError` when either the refs or the base record are
   * invalid. This is the foundation for phase-boundary handoffs that resume from
   * a checkpoint (spec: handoff checkpoints).
   */
  addHandoffRecordWithCheckpointRefs(record: unknown, refsInput: CheckpointRefsInput): HandoffRecord {
    const refsResult = buildCheckpointRefs(refsInput);
    if (!refsResult.ok) {
      throw new HandoffRecordError(refsResult.errors);
    }
    const base = validateHandoffRecord(record);
    if (!base.ok) {
      throw new HandoffRecordError(base.errors);
    }
    const withRefs = attachCheckpointRefs(base.record, refsResult.refs);
    return this.addHandoffRecord(withRefs);
  }

  getHandoffRecord(id: string): HandoffRecord | undefined {
    const record = this.handoffRecords.get(id);
    return record ? { ...record } : undefined;
  }

  listHandoffRecords(missionId?: string): HandoffRecord[] {
    return [...this.handoffRecords.values()]
      .filter((r) => (missionId ? r.missionId === missionId : true))
      .map((r) => ({ ...r }));
  }

  /**
   * Advance a stored handoff record through the lifecycle state machine
   * (spec Unit B1). The target state must be allowed by `nextStates` for the
   * current state; `acknowledged`/`committed` additionally require the
   * successor endpoint (the fresh session taking over) and stamp `ackAt`.
   * Returns the updated record; throws a `HandoffRecordError` for an unknown
   * id, an illegal transition, or a missing successor.
   */
  transitionHandoffRecord(id: string, to: HandoffState, successor?: HandoffEndpoint, ackAt?: string): HandoffRecord {
    return this.transitionHandoff(id, to, successor, ackAt);
  }

  private transitionHandoff(
    id: string,
    to: HandoffState,
    successor: HandoffEndpoint | undefined,
    ackAt: string | undefined,
  ): HandoffRecord {
    const current = this.handoffRecords.get(id);
    if (!current) {
      throw new HandoffRecordError([`unknown handoff record ${id}`]);
    }
    if (!nextStates(current.state).includes(to)) {
      throw new HandoffRecordError([`illegal handoff transition ${current.state} -> ${to}`]);
    }
    // Verify-before-revoke: a record that names a checkpoint (one without has nothing to verify; executeHandoff
    // rejects it) may be acknowledged only after that checkpoint was verified and the source fenced, in that order.
    // There is no exception for an observed rollover: observation only supplies the successor identity.
    if (to === "acknowledged" && current.checkpointSha && !(current.verifiedAt && current.sourceFencedAt)) {
      throw new HandoffRecordError([
        `handoff ${id} cannot be acknowledged before its checkpoint is verified and its source fenced`,
      ]);
    }
    const next: HandoffRecord = { ...current, state: to };
    if (to === "acknowledged" || to === "committed") {
      // A committed record inherits the successor + ackAt stamped at
      // acknowledgement; only a missing one is an error.
      const effectiveSuccessor = successor ?? current.successor;
      if (!effectiveSuccessor) {
        throw new HandoffRecordError([`successor is required for state ${to}`]);
      }
      next.successor = { ...effectiveSuccessor };
      next.ackAt = ackAt ?? current.ackAt ?? new Date().toISOString();
    }
    this.handoffRecords.set(id, { ...next });
    // Persist the transition: a restart restores the state lineage reported, not `prepared`.
    this.emit("handoff.transitioned", next.missionId, { actor: "system", handoff: { ...next } });
    this.lineageHandoff(next);
    return { ...next };
  }

  /** Abort an open handoff with a durable, reported reason (stored as `blockedReason`). Terminal records are left alone. */
  abortHandoff(id: string, reason: string): HandoffRecord {
    const current = this.handoffRecords.get(id);
    if (!current) throw new HandoffRecordError([`unknown handoff record ${id}`]);
    if (current.state === "aborted" || current.state === "committed") return { ...current };
    this.handoffRecords.set(id, { ...current, blockedReason: reason });
    return this.transitionHandoff(id, "aborted", undefined, undefined);
  }

  /** Persist a field stamp on a handoff record without changing its state. */
  private stampHandoff(id: string, patch: Pick<HandoffRecord, "verifiedAt" | "sourceFencedAt">): HandoffRecord {
    const current = this.handoffRecords.get(id);
    if (!current) throw new HandoffRecordError([`unknown handoff record ${id}`]);
    const next: HandoffRecord = { ...current, ...patch };
    this.handoffRecords.set(id, { ...next });
    this.emit("handoff.transitioned", next.missionId, { actor: "system", handoff: { ...next } });
    return { ...next };
  }

  /**
   * Step 1 of verify-before-revoke. Verifies `checkpoint` against the record; on success stamps `verifiedAt` and
   * advances prepared -> validated. On failure nothing is persisted and nothing advances, so the source lease and the
   * record stay exactly as they were. Repeating it on an already verified record is a no-op.
   */
  async verifyHandoff(id: string, checkpoint: TaskCheckpoint, deps: HandoffVerifyDeps): Promise<HandoffVerification> {
    const record = this.handoffRecords.get(id);
    if (!record) throw new HandoffRecordError([`unknown handoff record ${id}`]);
    if (record.state !== "prepared" && record.state !== "validated") {
      throw new HandoffRecordError([`handoff ${id} is ${record.state}; only prepared or validated can be verified`]);
    }
    const verdict = await verifyHandoffCheckpoint(record, checkpoint, deps);
    if (!verdict.ok) return verdict;
    if (!record.verifiedAt) {
      this.stampHandoff(id, { verifiedAt: new Date().toISOString() });
    }
    if (this.handoffRecords.get(id)?.state === "prepared") this.transitionHandoffRecord(id, "validated");
    return verdict;
  }

  /**
   * Step 2: run `fence` (lease fence, process quarantine) and stamp `sourceFencedAt`. Refuses unless the record is
   * verified. `fence` must be idempotent: when it throws nothing is stamped and the call can be retried. A record
   * already stamped is not fenced again.
   */
  async fenceHandoffSource(id: string, fence: () => Promise<void>): Promise<HandoffRecord> {
    const record = this.handoffRecords.get(id);
    if (!record) throw new HandoffRecordError([`unknown handoff record ${id}`]);
    if (!record.verifiedAt || record.state !== "validated") {
      throw new HandoffRecordError([`handoff ${id} must be verified before its source is fenced`]);
    }
    if (record.sourceFencedAt) return { ...record };
    await fence();
    return this.stampHandoff(id, { sourceFencedAt: new Date().toISOString() });
  }

  /**
   * Step 3: the successor takes over. Requires steps 1 and 2. Idempotent for the same successor (no second event, no
   * second lineage edge); a different successor for an acknowledged record is an error.
   */
  acknowledgeHandoff(id: string, successor: HandoffEndpoint): HandoffRecord {
    const record = this.handoffRecords.get(id);
    if (!record) throw new HandoffRecordError([`unknown handoff record ${id}`]);
    if (record.state === "acknowledged" || record.state === "committed") {
      if (record.successor?.sessionId !== successor.sessionId) {
        throw new HandoffRecordError([`handoff ${id} was already acknowledged by ${record.successor?.sessionId}`]);
      }
      return { ...record };
    }
    return this.transitionHandoff(id, "acknowledged", successor, undefined);
  }

  private lineageHandoff(record: HandoffRecord): void {
    this.lineageDo((l) =>
      l.handoff({
        id: record.id,
        kind: record.kind,
        missionId: record.missionId,
        fromSession: record.predecessor.sessionId,
        toSession: record.successor?.sessionId,
        state: record.state,
        checkpointSha: record.checkpointSha,
        fromGeneration: record.predecessor.generation,
        toGeneration: record.successor?.generation,
        cause: record.cause ?? null,
        fromModel: record.fromModel ?? null,
        toModel: record.toModel ?? null,
        at:
          record.ackAt && (record.state === "acknowledged" || record.state === "committed")
            ? record.ackAt
            : record.createdAt,
      }),
    );
  }

  /** Preserve a settled outcome while making failed lease cleanup durable and visible. */
  async recordOwnershipReleaseFailure(input: {
    missionId: string;
    taskId?: string;
    repoId?: string;
    generation: number;
    fencingToken: number;
    ownerId: string;
    renewBy: string;
    error: unknown;
  }): Promise<ReviewFinding> {
    const scope = input.repoId ? "repository" : "mission";
    const message = persistenceErrorMessage(input.error);
    const finding = this.addFinding({
      mission_id: input.missionId,
      task_id: input.taskId ?? null,
      severity: "major",
      category: "ownership_release",
      file: null,
      line: null,
      summary: `${scope} ownership release failed after outcome settlement`,
      evidence: JSON.stringify({
        scope,
        missionId: input.missionId,
        taskId: input.taskId ?? null,
        repoId: input.repoId ?? null,
        generation: input.generation,
        fencingToken: input.fencingToken,
        ownerId: input.ownerId,
        renewBy: input.renewBy,
        error: message,
      }),
      recommended_action: "Inspect writer health and reconcile the durable lease before the next mutation.",
    });
    // A failed flush remains queued and is also exposed through
    // persistenceDiagnostics(); never rewrite the already-settled outcome.
    await this.flush().catch(() => undefined);
    return finding;
  }

  // ── Durable reliability authority ──────────────────────────────────────

  bindWorkspaceManifest(manifest: WorkspaceManifest): WorkspaceManifest {
    if (!this.missions.has(manifest.missionId)) throw new Error(`unknown mission ${manifest.missionId}`);
    const copy = copyWorkspaceManifest(manifest);
    const prior = this.workspaceManifests.get(manifest.missionId);
    const type = prior ? "workspace.rebound" : "workspace.authorized";
    if (prior) this.invalidateCurrentCandidate(manifest.missionId, "workspace manifest rebound");
    this.workspaceManifests.set(manifest.missionId, copy);
    this.emit(type, manifest.missionId, { actor: "system", manifest: copy });
    return copyWorkspaceManifest(copy);
  }

  /** Publish a manifest only after its event is durably appended. */
  bindWorkspaceManifestDurably(
    manifest: WorkspaceManifest,
    expectedPredecessor: { generation: number; hash: string } | null,
  ): Promise<WorkspaceManifest> {
    const publish = this.emitChain.then(async () => {
      await this.drainPending();
      if (!this.missions.has(manifest.missionId)) throw new Error(`unknown mission ${manifest.missionId}`);
      const copy = copyWorkspaceManifest(manifest);
      const prior = this.workspaceManifests.get(manifest.missionId);
      const expectedGeneration = expectedPredecessor?.generation ?? 0;
      if (manifest.generation !== expectedGeneration + 1) {
        throw new Error(
          `workspace manifest generation must advance exactly once (${expectedGeneration} -> ${manifest.generation})`,
        );
      }
      const type = prior ? "workspace.rebound" : "workspace.authorized";
      const payload = structuredClone({ actor: "system", manifest: copy });
      const event: OrchestrationEvent = {
        event_id: id("oevt"),
        mission_id: manifest.missionId,
        timestamp: new Date().toISOString(),
        type,
        actor: "system",
        payload,
      };
      const stored: StoredEvent = {
        event_id: event.event_id,
        timestamp: event.timestamp,
        type: event.type,
        project_id: null,
        run_id: manifest.missionId,
        worker_id: null,
        payload,
      };
      let appended: StoredEvent | undefined;
      try {
        appended = await this.backend.appendConditionally(
          stored,
          () => {
            const durablePrior = this.backend
              .all()
              .filter(
                (candidate) =>
                  candidate.run_id === manifest.missionId &&
                  (candidate.type === "workspace.authorized" || candidate.type === "workspace.rebound"),
              )
              .at(-1)?.payload.manifest as WorkspaceManifest | undefined;
            if (expectedPredecessor === null) return durablePrior === undefined && manifest.generation === 1;
            return (
              durablePrior?.generation === expectedPredecessor.generation &&
              durablePrior.hash === expectedPredecessor.hash &&
              manifest.generation === expectedPredecessor.generation + 1
            );
          },
          () => this.apply(event),
        );
      } catch (error) {
        this.recordPersistenceFailure(event, error);
        throw error;
      }
      if (!appended) throw new Error("workspace manifest durable compare-and-swap was rejected");
      this.clearPersistenceFailure(event.event_id);
      if (prior) this.invalidateCurrentCandidate(manifest.missionId, "workspace manifest rebound");
      return copyWorkspaceManifest(copy);
    });
    this.emitChain = publish.then(
      () => undefined,
      () => undefined,
    );
    return publish;
  }

  getWorkspaceManifest(missionId: string): WorkspaceManifest | undefined {
    const manifest = this.workspaceManifests.get(missionId);
    return manifest ? copyWorkspaceManifest(manifest) : undefined;
  }

  /**
   * Durably record a model-routing decision (why a worker ran on a model). One event per change: a decision identical
   * to the latest one for the same task+role writes nothing. Best-effort: never throws, so a failure to persist can
   * never fail dispatch. Returns whether an event was written.
   */
  recordRoutingDecision(decision: RoutingDecision): boolean {
    try {
      if (!ROUTING_REASONS.has(decision.reason)) return false;
      const mission = this.tasks.get(decision.taskId)?.mission_id ?? decision.missionId;
      if (!mission || !this.missions.has(mission)) return false;
      const next = normalizeRoutingDecision({ ...decision, missionId: mission });
      const key = `${next.taskId}|${next.role}`;
      const current = this.routingDecisions.get(key);
      if (current && sameRoutingDecision(current, next)) return false;
      const event = this.emit("task.routing_decided", mission, {
        actor: "system",
        task_id: next.taskId,
        role: next.role,
        pin: next.pin,
        chosen: next.chosen,
        reason: next.reason,
        ...(next.refusal ? { refusal: next.refusal } : {}),
        ...(next.from ? { from: next.from } : {}),
        ...(next.to ? { to: next.to } : {}),
        ...(next.errorClass ? { error_class: next.errorClass } : {}),
      });
      this.apply(event);
      return true;
    } catch {
      return false;
    }
  }

  /** Latest routing decision per task+role of a mission, oldest first. */
  listRoutingDecisions(missionId: string): RoutingDecision[] {
    return [...this.routingDecisions.values()].filter((d) => d.missionId === missionId).map((d) => ({ ...d }));
  }

  private applyTaskModelSwitch(taskId: string, model: string | undefined, resumeFromSha: string | undefined): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    if (model !== undefined) task.execution_requirements = { ...task.execution_requirements, model };
    if (resumeFromSha) task.repair_base_candidate_sha = resumeFromSha;
  }

  /**
   * Durable model override for a task: every LATER execution of it (the scheduler's retry, a recovery dispatch) asks for
   * `model` through the ordinary `execution_requirements.model` seam, and starts from `resumeFromSha` (a Git-verified
   * checkpoint) when given. Idempotent: switching to the model the task already carries writes nothing, so a crash
   * between the switch and the rest of a handoff can simply replay it. Terminal tasks are immutable.
   */
  switchTaskModel(taskId: string, model: string, resumeFromSha?: string, handoffId?: string): OrchestrationTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`unknown task ${taskId}`);
    if (TERMINAL_TASK_STATUSES.has(task.status)) throw new Error(`terminal task ${taskId} is immutable`);
    const alreadyThere =
      task.execution_requirements.model === model &&
      (resumeFromSha === undefined || task.repair_base_candidate_sha === resumeFromSha);
    if (!alreadyThere) {
      this.applyTaskModelSwitch(taskId, model, resumeFromSha);
      this.emit("task.model_switched", task.mission_id, {
        actor: "system",
        task_id: taskId,
        model,
        ...(resumeFromSha ? { resume_from_sha: resumeFromSha } : {}),
        ...(handoffId ? { handoff_id: handoffId } : {}),
      });
    }
    return this.getTask(taskId)!;
  }

  /**
   * Start every LATER execution of the task from `resumeFromSha` (a Git-verified checkpoint) WITHOUT choosing a model: a
   * context handoff whose model cannot be pinned still must not throw the verified work away. Same event as a model
   * switch, minus the model; idempotent like it. Terminal tasks are immutable.
   */
  resumeTaskFromCheckpoint(taskId: string, resumeFromSha: string, handoffId?: string): OrchestrationTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`unknown task ${taskId}`);
    if (TERMINAL_TASK_STATUSES.has(task.status)) throw new Error(`terminal task ${taskId} is immutable`);
    if (task.repair_base_candidate_sha !== resumeFromSha) {
      this.applyTaskModelSwitch(taskId, undefined, resumeFromSha);
      this.emit("task.model_switched", task.mission_id, {
        actor: "system",
        task_id: taskId,
        resume_from_sha: resumeFromSha,
        ...(handoffId ? { handoff_id: handoffId } : {}),
      });
    }
    return this.getTask(taskId)!;
  }

  getTaskCheckpoint(checkpointId: string): TaskCheckpoint | undefined {
    const checkpoint = this.taskCheckpoints.get(checkpointId);
    return checkpoint ? copyTaskCheckpoint(checkpoint) : undefined;
  }

  checkpointTask(checkpoint: TaskCheckpoint): TaskCheckpoint {
    const task = this.tasks.get(checkpoint.taskId);
    if (!task || task.mission_id !== checkpoint.missionId) throw new Error(`unknown task ${checkpoint.taskId}`);
    const copy = copyTaskCheckpoint(checkpoint);
    this.recordTaskCheckpoint(copy);
    this.emit("task.checkpointed", checkpoint.missionId, {
      actor: "system",
      checkpoint: copy,
    });
    return copyTaskCheckpoint(copy);
  }

  /**
   * Serialize the authority check with durable checkpoint publication.
   * Unlike checkpointTask(), this does not expose the checkpoint in memory or
   * enqueue its event before the expected execution identity is current.
   */
  publishCheckpointIfAuthoritative(checkpoint: TaskCheckpoint): Promise<TaskCheckpoint> {
    const publish = this.emitChain.then(async () => {
      await this.drainPending();
      this.assertCheckpointAuthoritative(checkpoint);

      const copy = copyTaskCheckpoint(checkpoint);
      const priorSession = this.priorCheckpointSession(checkpoint);
      const payload = structuredClone({ actor: "system", checkpoint: copy });
      const event: OrchestrationEvent = {
        event_id: id("oevt"),
        mission_id: checkpoint.missionId,
        timestamp: new Date().toISOString(),
        type: "task.checkpointed",
        actor: "system",
        payload,
      };
      const stored: StoredEvent = {
        event_id: event.event_id,
        timestamp: event.timestamp,
        type: event.type,
        project_id: null,
        run_id: checkpoint.missionId,
        worker_id: null,
        payload,
      };
      let authorityError: unknown;
      try {
        const appended = await this.backend.appendConditionally(
          stored,
          () => {
            try {
              this.assertCheckpointAuthoritative(checkpoint);
              return true;
            } catch (error) {
              authorityError = error;
              return false;
            }
          },
          () => this.apply(event),
        );
        if (!appended) throw authorityError ?? new Error("checkpoint origin mismatch");
      } catch (error) {
        if (!authorityError) this.recordPersistenceFailure(event, error);
        throw error;
      }
      this.clearPersistenceFailure(event.event_id);
      this.lineageCheckpointVerified(copy, priorSession);
      return copyTaskCheckpoint(copy);
    });
    this.emitChain = publish.then(
      () => undefined,
      () => undefined,
    );
    return publish;
  }

  /** Session of the latest earlier checkpoint of the same execution, if any. */
  private priorCheckpointSession(checkpoint: TaskCheckpoint): string | null {
    const earlier = this.listTaskCheckpoints(checkpoint.missionId, checkpoint.taskId).filter(
      (candidate) => candidate.executionId === checkpoint.executionId && candidate.sessionId,
    );
    // No earlier checkpoint: the session the execution itself recorded is the one being replaced.
    return earlier.at(-1)?.sessionId ?? this.executions.get(checkpoint.executionId)?.session_id ?? null;
  }

  /** Verified checkpoint: artifact produced by the attempt; a changed session id is a rollover of the same attempt. */
  private lineageCheckpointVerified(checkpoint: TaskCheckpoint, priorSession: string | null): void {
    const execution = this.executions.get(checkpoint.executionId);
    if (!execution || !this.lineageAgentExecution(execution)) return;
    this.lineageSessionChange(execution, priorSession, checkpoint.sessionId ?? null, checkpoint.createdAt);
    this.acknowledgeObservedHandoffs(execution, priorSession, checkpoint.sessionId ?? null);
    this.lineageDo((l) =>
      l.checkpointVerified({
        checkpointId: checkpoint.checkpointId,
        attempt: checkpoint.executionId,
        missionId: checkpoint.missionId,
        taskId: checkpoint.taskId,
        sequence: checkpoint.sequence,
        commit: checkpoint.candidateSha,
        at: checkpoint.createdAt,
      }),
    );
  }

  private assertCheckpointAuthoritative(checkpoint: TaskCheckpoint): void {
    this.assertExecutionAuthoritative(checkpoint.executionId);
    const task = this.tasks.get(checkpoint.taskId);
    const repository = this.workspaceManifests
      .get(checkpoint.missionId)
      ?.repositories.find((candidate) => candidate.repoId === checkpoint.repoId);
    const mismatches = [
      !task || task.mission_id !== checkpoint.missionId ? "task" : null,
      task?.assigned_execution_id && task.assigned_execution_id !== checkpoint.executionId
        ? "execution assignment"
        : null,
      task?.repo_id !== checkpoint.repoId ? "repository" : null,
      !repository || repository.baseSha !== checkpoint.baseSha ? "base" : null,
      (task?.mission_generation ?? 0) !== checkpoint.missionGeneration ? "mission generation" : null,
      (task?.candidate_generation ?? 0) !== checkpoint.candidateGeneration ? "candidate generation" : null,
      (task?.fencing_token ?? 0) !== checkpoint.fencingToken ? "fencing token" : null,
    ].filter((value): value is string => value !== null);
    if (mismatches.length > 0) throw new Error(`checkpoint origin mismatch: ${mismatches.join(", ")}`);
  }

  /** Worker checkpoints only; orchestrator phase checkpoints are read through listOrchestratorCheckpoints. */
  listTaskCheckpoints(missionId?: string, taskId?: string): TaskCheckpoint[] {
    return this.sortedCheckpoints(missionId, taskId, false);
  }

  /** Checkpoints the orchestrating session wrote at phase boundaries (oldest first). */
  listOrchestratorCheckpoints(missionId?: string): TaskCheckpoint[] {
    return this.sortedCheckpoints(missionId, undefined, true);
  }

  private sortedCheckpoints(
    missionId: string | undefined,
    taskId: string | undefined,
    orchestrator: boolean,
  ): TaskCheckpoint[] {
    return [...this.taskCheckpoints.values()]
      .filter((checkpoint) => (checkpoint.scope === "orchestrator") === orchestrator)
      .filter((checkpoint) => (missionId ? checkpoint.missionId === missionId : true))
      .filter((checkpoint) => (taskId ? checkpoint.taskId === taskId : true))
      .sort(
        (left, right) =>
          (this.taskCheckpointLastEventOrdinals.get(left.checkpointId) ?? 0) -
          (this.taskCheckpointLastEventOrdinals.get(right.checkpointId) ?? 0),
      )
      .map(copyTaskCheckpoint);
  }

  private recordTaskCheckpoint(checkpoint: TaskCheckpoint): void {
    const copy = copyTaskCheckpoint(checkpoint);
    this.taskCheckpoints.set(copy.checkpointId, copy);
    this.taskCheckpointLastEventOrdinals.set(copy.checkpointId, ++this.taskCheckpointEventOrdinal);
  }

  /**
   * (#416) Record that a disk-pressure suspend interrupted `taskIds`. One
   * open episode per mission: a fresh-incident re-suspend (the controller's
   * re-suspension path) merges additional RUNNING tasks into the open episode
   * instead of stacking a second one. Deterministic: replay reproduces the
   * same episode from the durable event.
   */
  markDiskSuspendEpisode(
    missionId: string,
    input: { episodeId?: string; taskIds: readonly string[]; incidentPath?: string; markedAt?: string },
  ): DiskSuspendEpisode {
    if (!this.missions.has(missionId)) throw new Error(`unknown mission ${missionId}`);
    const open = this.diskSuspendEpisodes.find((e) => e.missionId === missionId && e.resolvedAt === null);
    if (open) {
      const added = input.taskIds.filter((taskId) => !open.taskIds.includes(taskId));
      if (added.length > 0) {
        open.taskIds.push(...added);
        if (input.incidentPath && !open.incidentPath) open.incidentPath = input.incidentPath;
        this.emit("mission.disk_suspend_marked", missionId, {
          actor: "system",
          episode: structuredClone(open),
        });
      }
      return structuredClone(open);
    }
    const episode: DiskSuspendEpisode = {
      episodeId: input.episodeId ?? id("DSE"),
      missionId,
      ...(input.incidentPath ? { incidentPath: input.incidentPath } : {}),
      taskIds: [...new Set(input.taskIds)],
      markedAt: input.markedAt ?? new Date().toISOString(),
      resolvedAt: null,
    };
    this.diskSuspendEpisodes.push(episode);
    this.emit("mission.disk_suspend_marked", missionId, { actor: "system", episode: structuredClone(episode) });
    return structuredClone(episode);
  }

  /** (#416) Close the open disk-suspend episode for the mission (incident recovered). */
  resolveDiskSuspendEpisode(missionId: string, resolvedAt?: string): DiskSuspendEpisode | undefined {
    const episode = [...this.diskSuspendEpisodes]
      .reverse()
      .find((entry) => entry.missionId === missionId && entry.resolvedAt === null);
    if (!episode) return undefined;
    episode.resolvedAt = resolvedAt ?? new Date().toISOString();
    this.emit("mission.disk_suspend_resolved", missionId, {
      actor: "system",
      episodeId: episode.episodeId,
      resolvedAt: episode.resolvedAt,
    });
    return structuredClone(episode);
  }

  /** (#416) The open disk-suspend episode for the mission, if any. */
  getOpenDiskSuspendEpisode(missionId: string): DiskSuspendEpisode | undefined {
    const episode = [...this.diskSuspendEpisodes]
      .reverse()
      .find((entry) => entry.missionId === missionId && entry.resolvedAt === null);
    return episode ? structuredClone(episode) : undefined;
  }

  /** (#416) All disk-suspend episodes for the mission, oldest first (audit). */
  listDiskSuspendEpisodes(missionId?: string): DiskSuspendEpisode[] {
    return this.diskSuspendEpisodes
      .filter((episode) => (missionId ? episode.missionId === missionId : true))
      .map((episode) => structuredClone(episode));
  }

  classifyFailure(classification: FailureClassification): FailureClassification {
    if (!this.missions.has(classification.missionId)) throw new Error(`unknown mission ${classification.missionId}`);
    const copy = copyFailureClassification(classification);
    this.applyDiskSuspendOverride(copy);
    this.failureClassifications.set(copy.classificationId, copy);
    this.emit("failure.classified", classification.missionId, {
      actor: "system",
      classification: copy,
    });
    return copyFailureClassification(copy);
  }

  /**
   * (#416) A task that was RUNNING when a disk-pressure suspend fired and then
   * fails with a transient/interruption signature is diagnosed
   * `DISK_SUSPENDED`: recovery resumes it from its last checkpoint (the fence/
   * reconcile action) and the outage is waited out — never terminal by count.
   * Genuine defects (validation, review, merge, authorization, scope,
   * requirement, deadlock) are never excused by a concurrent disk outage, and
   * failures of tasks that were NOT running at suspend are untouched. The
   * classificationId stays the caller's: only the diagnosis and the budget
   * fingerprint change, so caller identity checks keep working.
   */
  private applyDiskSuspendOverride(copy: FailureClassification): void {
    if (copy.category === "DISK_SUSPENDED" || !copy.taskId) return;
    if (!DISK_SUSPENDED_EXCUSABLE.has(copy.category)) return;
    const episode = [...this.diskSuspendEpisodes]
      .reverse()
      .find((entry) => entry.missionId === copy.missionId && entry.resolvedAt === null);
    if (!episode || !episode.taskIds.includes(copy.taskId)) return;
    copy.category = "DISK_SUSPENDED";
    copy.summary = `${copy.summary} [interrupted by disk suspend ${episode.episodeId}${
      episode.incidentPath ? ` on ${episode.incidentPath}` : ""
    }]`;
    copy.fingerprint = failureFingerprint({
      missionId: copy.missionId,
      taskId: copy.taskId,
      executionId: copy.executionId,
      summary: copy.summary,
      evidenceRefs: copy.evidenceRefs,
      category: "DISK_SUSPENDED",
    });
  }

  listFailureClassifications(missionId?: string): FailureClassification[] {
    return [...this.failureClassifications.values()]
      .filter((classification) => (missionId ? classification.missionId === missionId : true))
      .map(copyFailureClassification);
  }

  getFailureClassification(classificationId: string): FailureClassification | undefined {
    const classification = this.failureClassifications.get(classificationId);
    return classification ? copyFailureClassification(classification) : undefined;
  }

  planRecovery(decision: RecoveryDecision): RecoveryDecision {
    if (!this.missions.has(decision.missionId)) throw new Error(`unknown mission ${decision.missionId}`);
    const classification = this.failureClassifications.get(decision.classificationId);
    if (!classification || classification.missionId !== decision.missionId) {
      throw new Error(`unknown failure classification ${decision.classificationId}`);
    }
    if (this.recoveryDecisions.has(decision.recoveryId)) {
      throw new Error(`duplicate recovery ID ${decision.recoveryId}`);
    }
    const mission = this.missions.get(decision.missionId)!;
    if (decision.action === "REPAIR_BLOCKED_MISSION" && (mission.status !== "BLOCKED" || !mission.blocked_episode_id)) {
      throw new Error("blocked-mission repair must be planned during a durable BLOCKED episode");
    }
    const copy: RecoveryDecision = {
      ...decision,
      ...(decision.startingCandidateContent
        ? { startingCandidateContent: { ...decision.startingCandidateContent } }
        : {}),
      status: "planned",
      resumptionGeneration: this.listMissionResumptions(decision.missionId).at(-1)?.generation ?? 0,
      ...(mission.status === "BLOCKED" && decision.action !== "STOP"
        ? { blockedEpisodeId: mission.blocked_episode_id }
        : {}),
    };
    this.recoveryDecisions.set(copy.recoveryId, copy);
    this.emit("recovery.planned", decision.missionId, {
      actor: "system",
      decision: copy,
    });
    return copyRecoveryDecision(copy);
  }

  transitionRecovery(recoveryId: string, status: Exclude<RecoveryStatus, "planned">): RecoveryDecision {
    const decision = this.recoveryDecisions.get(recoveryId);
    if (!decision) throw new Error(`unknown recovery ${recoveryId}`);
    // The scheduler and orchestrator may observe the same terminal outcome.
    // A replay may acknowledge it, but must never change that outcome.
    if (decision.status === status && (status === "succeeded" || status === "failed" || status === "exhausted")) {
      return copyRecoveryDecision(decision);
    }
    if (!RECOVERY_TRANSITIONS[decision.status].includes(status)) {
      throw new Error(`illegal recovery transition ${decision.status} -> ${status}`);
    }
    if (status === "started" && decision.action === "REPAIR_BLOCKED_MISSION") {
      throw new Error("blocked-mission repair must start atomically through transitionMission");
    }
    const next = { ...decision, status };
    this.recoveryDecisions.set(recoveryId, next);
    this.emit(`recovery.${status}` as OrchestrationEventType, decision.missionId, {
      actor: "system",
      decision: next,
    });
    return copyRecoveryDecision(next);
  }

  listRecoveryDecisions(missionId?: string): RecoveryDecision[] {
    return [...this.recoveryDecisions.values()]
      .filter((decision) => (missionId ? decision.missionId === missionId : true))
      .map(copyRecoveryDecision);
  }

  getRecoveryDecision(recoveryId: string): RecoveryDecision | undefined {
    const decision = this.recoveryDecisions.get(recoveryId);
    return decision ? copyRecoveryDecision(decision) : undefined;
  }

  supersedeTask(supersession: TaskSupersession): TaskSupersession {
    const failed = this.tasks.get(supersession.failedTaskId);
    const legacyRecovery =
      failed?.status === "CANCELED" &&
      supersession.recoveryDecisionId &&
      this.getRecoveryDecision(supersession.recoveryDecisionId)?.action === "FENCE_RECONCILE_AND_RESUME" &&
      (this.getRecoveryDecision(supersession.recoveryDecisionId)?.resumptionGeneration ?? 0) ===
        (this.listMissionResumptions(supersession.missionId).at(-1)?.generation ?? 0) &&
      this.legacyCanceledRecovery(supersession.missionId).recoverableTaskIds.includes(failed.task_id);
    if (!failed || failed.mission_id !== supersession.missionId || (failed.status !== "FAILED" && !legacyRecovery)) {
      throw new Error(`supersession requires a failed task ${supersession.failedTaskId}`);
    }
    if (supersession.replacementTaskIds.length === 0) throw new Error("supersession requires replacement task IDs");
    if (this.taskSupersessions.has(supersession.supersessionId)) {
      throw new Error(`duplicate supersession ID ${supersession.supersessionId}`);
    }
    if (new Set(supersession.replacementTaskIds).size !== supersession.replacementTaskIds.length) {
      throw new Error("supersession requires unique replacement task IDs");
    }
    if (supersession.replacementTaskIds.includes(failed.task_id)) {
      throw new Error(`failed task ${failed.task_id} cannot replace itself`);
    }
    if (this.listTaskSupersessions(supersession.missionId).some((entry) => entry.failedTaskId === failed.task_id)) {
      throw new Error(`task ${failed.task_id} is already superseded`);
    }
    const failedAcceptance = new Set(failed.acceptance_ids ?? []);
    const declaredAcceptance = new Set(supersession.acceptanceIds);
    if (failed.repo_id !== supersession.repoId || [...failedAcceptance].some((id) => !declaredAcceptance.has(id))) {
      throw new Error("supersession does not match failed task repository coverage and acceptance coverage");
    }
    const expectedCoverage = taskCoverageFingerprint(failed);
    if (supersession.coverageFingerprint !== expectedCoverage) {
      throw new Error("supersession does not match immutable failed task coverage");
    }
    const replacements = supersession.replacementTaskIds.map((taskId) => this.tasks.get(taskId));
    if (replacements.some((task) => !task || task.mission_id !== supersession.missionId)) {
      throw new Error("supersession contains an unknown replacement task ID");
    }
    const coveredAcceptance = new Set(replacements.flatMap((task) => task?.acceptance_ids ?? []));
    if (
      replacements.some((task) => task?.repo_id !== supersession.repoId) ||
      [...declaredAcceptance].some((id) => !coveredAcceptance.has(id))
    ) {
      throw new Error("replacement tasks do not provide matching repository coverage and acceptance coverage");
    }
    if (supersession.recoveryDecisionId) {
      const decision = this.recoveryDecisions.get(supersession.recoveryDecisionId);
      if (!decision || decision.missionId !== supersession.missionId) {
        throw new Error("supersession recovery decision does not match mission");
      }
      if (!supersession.expectedReplacementFingerprints) {
        throw new Error("recovery supersession requires replacement fingerprints");
      }
      if (Object.keys(supersession.expectedReplacementFingerprints).length !== replacements.length) {
        throw new Error("recovery supersession requires exactly one fingerprint per ordered replacement");
      }
      for (const replacement of replacements) {
        const authority = replacement?.recovery_authority;
        const expected = supersession.expectedReplacementFingerprints?.[replacement!.task_id];
        if (
          replacement?.replacement_spec_fingerprint !== expected ||
          (authority !== undefined &&
            (authority.recoveryDecisionId !== supersession.recoveryDecisionId ||
              authority.supersessionId !== supersession.supersessionId ||
              authority.originalTaskId !== supersession.failedTaskId ||
              expected !== authority.expectedReplacementFingerprint))
        ) {
          throw new Error("supersession replacement recovery fingerprint mismatch");
        }
      }
    }
    const copy = copyTaskSupersession(supersession);
    this.taskSupersessions.set(copy.supersessionId, copy);
    this.emit("task.superseded", supersession.missionId, {
      actor: "system",
      supersession: copy,
    });
    return copyTaskSupersession(copy);
  }

  listTaskSupersessions(missionId?: string): TaskSupersession[] {
    return [...this.taskSupersessions.values()]
      .filter((supersession) => (missionId ? supersession.missionId === missionId : true))
      .map(copyTaskSupersession);
  }

  /** Current transitive leaves for a task's immutable supersession lineage. */
  taskSupersessionLeaves(taskId: string, visiting = new Set<string>()): OrchestrationTask[] {
    if (visiting.has(taskId)) return [];
    const lineage = [...this.taskSupersessions.values()].find((entry) => entry.failedTaskId === taskId);
    const task = this.tasks.get(taskId);
    if (!lineage) return task ? [copyTask(task)] : [];
    const next = new Set(visiting).add(taskId);
    return lineage.replacementTaskIds.flatMap((replacementId) => this.taskSupersessionLeaves(replacementId, next));
  }

  isTaskSatisfiedBySupersession(taskId: string): boolean {
    const leaves = this.taskSupersessionLeaves(taskId);
    return leaves.length > 0 && leaves.every((task) => task.status === "SUCCEEDED");
  }

  getTaskSupersession(supersessionId: string): TaskSupersession | undefined {
    const supersession = this.taskSupersessions.get(supersessionId);
    return supersession ? copyTaskSupersession(supersession) : undefined;
  }

  invalidateEvidence(invalidation: EvidenceInvalidation): EvidenceInvalidation {
    if (!this.missions.has(invalidation.missionId)) throw new Error(`unknown mission ${invalidation.missionId}`);
    const copy = copyEvidenceInvalidation(invalidation);
    this.evidenceInvalidations.set(copy.invalidationId, copy);
    this.emit("evidence.invalidated", invalidation.missionId, {
      actor: "system",
      invalidation: copy,
    });
    return copyEvidenceInvalidation(copy);
  }

  recordCandidate(
    missionId: string,
    rawIdentity: CandidateEvidenceIdentity,
    reason: string,
    provenance: { taskId: string; executionId: string },
  ): CandidateRevision {
    if (!this.missions.has(missionId)) throw new Error(`unknown mission ${missionId}`);
    const identity = this.assertCandidateIdentity(missionId, rawIdentity, hashCandidateEvidenceIdentity(rawIdentity));
    const identityHash = hashCandidateEvidenceIdentity(identity);
    this.assertCandidateProvenance(missionId, identity, provenance.taskId, provenance.executionId);
    this.assertUnusedCandidateExecution(provenance.executionId);
    const key = candidateKey(missionId, identity.repoId);
    const prior = this.candidates.get(key);
    if (prior && prior.identityHash !== identityHash) this.invalidateCandidate(prior, reason);
    // A same-content re-record (e.g. gate evidence re-published over the
    // reconstructed candidate) keeps the reconstruction origin: the marker
    // documents where the content CAME FROM, which later evidence does not
    // change. A different-content candidate starts a fresh origin.
    const carriedOrigin = prior && prior.identityHash === identityHash ? prior.reconstructedFrom : undefined;
    const candidate: CandidateRevision = {
      missionId,
      taskId: provenance.taskId,
      executionId: provenance.executionId,
      identity,
      identityHash,
      reason: reason.trim() || "candidate changed",
      recordedAt: new Date().toISOString(),
      ...(carriedOrigin ? { reconstructedFrom: carriedOrigin } : {}),
    };
    this.candidates.set(key, candidate);
    this.candidateExecutionIds.add(candidate.executionId);
    this.emit("candidate.changed", missionId, { actor: "system", candidate });
    return copyCandidateRevision(candidate);
  }

  /**
   * Record a candidate reconstructed (Git-verified) from preserved worker work
   * after the producing execution failed before publishing (#360). Unlike
   * {@link recordCandidate} this does NOT require a SUCCEEDED authoritative
   * execution for provenance — the trust anchor is instead that the source
   * checkpoint's candidateSha is Git-verifiable and matches this identity.
   * The candidate is marked with `reconstructedFrom` so it stays auditable.
   *
   * NOTE(#360): the caller is responsible for ensuring the candidate target
   * worktree carries this candidate's content before the gate runs (validation
   * with candidateScoped backends throws CANDIDATE_UNAVAILABLE otherwise).
   */
  recordReconstructedCandidate(
    missionId: string,
    rawIdentity: CandidateEvidenceIdentity,
    source: { checkpointId: string; branch: string | null },
    reason?: string,
  ): CandidateRevision {
    if (!this.missions.has(missionId)) throw new Error(`unknown mission ${missionId}`);
    const identity = this.assertCandidateIdentity(missionId, rawIdentity, hashCandidateEvidenceIdentity(rawIdentity));
    const identityHash = hashCandidateEvidenceIdentity(identity);
    const checkpoint = this.taskCheckpoints.get(source.checkpointId);
    if (!checkpoint || checkpoint.missionId !== missionId)
      throw new Error(`reconstruction source checkpoint not found for ${missionId}`);
    if (checkpoint.candidateSha !== identity.candidateSha)
      throw new Error("reconstruction source checkpoint sha does not match the candidate identity");
    if (checkpoint.repoId !== identity.repoId)
      throw new Error("reconstruction source checkpoint repository does not match the candidate identity");
    const key = candidateKey(missionId, identity.repoId);
    const prior = this.candidates.get(key);
    if (prior && prior.identityHash !== identityHash)
      this.invalidateCandidate(prior, reason ?? "candidate reconstructed from preserved worker work");
    const candidate: CandidateRevision = {
      missionId,
      taskId: checkpoint.taskId,
      executionId: checkpoint.executionId,
      identity,
      identityHash,
      reason: (reason ?? "").trim() || "candidate reconstructed from preserved worker work",
      recordedAt: new Date().toISOString(),
      reconstructedFrom: {
        checkpointId: source.checkpointId,
        branch: source.branch ?? checkpoint.branch,
        candidateSha: identity.candidateSha,
        reconstructedAt: new Date().toISOString(),
      },
    };
    this.candidates.set(key, candidate);
    this.emit("candidate.changed", missionId, { actor: "system", candidate });
    return copyCandidateRevision(candidate);
  }

  getCandidate(missionId: string, repoId?: string): CandidateRevision | undefined {
    const candidates = [...this.candidates.values()].filter((entry) => entry.missionId === missionId);
    const candidate = repoId
      ? this.candidates.get(candidateKey(missionId, repoId))
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    return candidate ? copyCandidateRevision(candidate) : undefined;
  }

  listCandidates(missionId: string): CandidateRevision[] {
    return [...this.candidates.values()].filter((entry) => entry.missionId === missionId).map(copyCandidateRevision);
  }

  evidenceDiagnostics(missionId: string): string[] {
    return [...(this.evidenceReplayErrors.get(missionId) ?? [])];
  }

  recordValidationEvidence(raw: ValidationEvidence): ValidationEvidence {
    this.assertValidationEvidence(raw);
    this.assertUnusedEvidenceExecution(raw.executionId, this.validationEvidence.values());
    const evidence = copyValidationEvidence({
      ...raw,
      recordedAt: this.freshEvidenceTimestamp(raw),
    });
    this.validationEvidence.set(evidence.evidenceId, evidence);
    this.emit("evidence.validation_recorded", evidence.missionId, {
      actor: "system",
      evidence,
    });
    return copyValidationEvidence(evidence);
  }

  listValidationEvidence(missionId?: string): ValidationEvidence[] {
    return [...this.validationEvidence.values()]
      .filter((evidence) => (missionId ? evidence.missionId === missionId : true))
      .map(copyValidationEvidence);
  }

  recordReviewEvidence(raw: ReviewEvidence): ReviewEvidence {
    this.assertReviewEvidence(raw);
    this.assertUnusedEvidenceExecution(raw.executionId, this.reviewEvidence.values());
    const evidence = copyReviewEvidence({
      ...raw,
      recordedAt: this.freshEvidenceTimestamp(raw),
    });
    this.reviewEvidence.set(evidence.evidenceId, evidence);
    this.emit("evidence.review_recorded", evidence.missionId, {
      actor: "system",
      evidence,
    });
    this.lineageReviewRecorded(evidence);
    return copyReviewEvidence(evidence);
  }

  listReviewEvidence(missionId?: string): ReviewEvidence[] {
    return [...this.reviewEvidence.values()]
      .filter((evidence) => (missionId ? evidence.missionId === missionId : true))
      .map(copyReviewEvidence);
  }

  private assertEvidenceRecord(missionId: string, identity: CandidateEvidenceIdentity, identityHash: string): void {
    this.assertCandidateIdentity(missionId, identity, identityHash);
  }

  private assertCandidateIdentity(
    missionId: string,
    raw: CandidateEvidenceIdentity,
    identityHash: string,
  ): CandidateEvidenceIdentity {
    if (!this.missions.has(missionId)) throw new Error(`unknown mission ${missionId}`);
    const identity = buildCandidateEvidenceIdentity(raw);
    if (hashCandidateEvidenceIdentity(identity) !== identityHash) throw new Error("malformed candidate evidence hash");
    const manifest = this.workspaceManifests.get(missionId);
    if (!manifest || manifest.hash !== identity.workspaceManifestHash)
      throw new Error("candidate identity does not match the current workspace manifest");
    const binding = manifest.repositories.find((repository) => repository.repoId === identity.repoId);
    if (!binding || binding.baseSha !== identity.baseSha)
      throw new Error("candidate identity does not match the current repository/base");
    return identity;
  }

  private assertEvidenceProvenance(raw: ValidationEvidence | ReviewEvidence, backend: "validation" | "review"): void {
    this.assertEvidenceRecord(raw.missionId, raw.identity, raw.identityHash);
    const task = this.tasks.get(raw.taskId);
    const execution = this.executions.get(raw.executionId);
    if (!task || !execution) throw new Error("evidence execution is not a successful authoritative execution");
    this.assertSettledExecutionIdentity(task, execution, raw.identity, backend);
    if (
      task.mission_id !== raw.missionId ||
      execution.mission_id !== raw.missionId ||
      execution.task_id !== task.task_id
    )
      throw new Error("evidence provenance mission/task mismatch");
    if (
      task.repo_id !== raw.identity.repoId ||
      execution.repo_id !== raw.identity.repoId ||
      execution.base_sha !== raw.identity.baseSha
    )
      throw new Error("evidence provenance repository mismatch");
  }

  private assertCandidateProvenance(
    missionId: string,
    identity: CandidateEvidenceIdentity,
    taskId?: string,
    executionId?: string,
  ): void {
    const task = taskId ? this.tasks.get(taskId) : undefined;
    const execution = executionId ? this.executions.get(executionId) : undefined;
    if (!task || !execution) throw new Error("candidate requires a successful authoritative execution");
    this.assertSettledExecutionIdentity(task, execution, identity);
    if (task.mission_id !== missionId || execution.mission_id !== missionId || execution.task_id !== task.task_id)
      throw new Error("candidate provenance mission/task mismatch");
    if (
      task.repo_id !== identity.repoId ||
      execution.repo_id !== identity.repoId ||
      execution.base_sha !== identity.baseSha
    )
      throw new Error("candidate provenance repository mismatch");
  }

  /**
   * Replay-time validation for a reconstructed candidate (#360): the trust
   * anchor is the source checkpoint, whose candidateSha and repoId must match
   * the candidate identity — the same checks recordReconstructedCandidate
   * performs at write time. The source checkpoint's producing execution is
   * deliberately not SUCCEEDED, so assertCandidateProvenance must NOT apply.
   */
  private assertReconstructedCandidateProvenance(
    missionId: string,
    identity: CandidateEvidenceIdentity,
    source: ReconstructedCandidateSource,
  ): void {
    const checkpoint = this.taskCheckpoints.get(source.checkpointId);
    if (!checkpoint || checkpoint.missionId !== missionId)
      throw new Error(`reconstruction source checkpoint not found for ${missionId}`);
    if (checkpoint.candidateSha !== identity.candidateSha)
      throw new Error("reconstruction source checkpoint sha does not match the candidate identity");
    if (checkpoint.repoId !== identity.repoId)
      throw new Error("reconstruction source checkpoint repository does not match the candidate identity");
  }

  private assertSettledExecutionIdentity(
    task: OrchestrationTask,
    execution: Execution,
    identity: CandidateEvidenceIdentity,
    backend?: "validation" | "review",
  ): void {
    if (
      execution.status !== "SUCCEEDED" ||
      !execution.ended_at ||
      !Number.isFinite(Date.parse(execution.ended_at)) ||
      (backend !== undefined && execution.backend !== backend)
    )
      throw new Error("evidence execution is not a successful authoritative execution");
    const mismatches = [
      task.mission_generation !== identity.missionGeneration ? "mission generation" : null,
      execution.mission_generation !== identity.missionGeneration ? "execution mission generation" : null,
      task.candidate_generation !== execution.candidate_generation ? "candidate generation" : null,
      task.fencing_token !== execution.fencing_token ? "fencing token" : null,
      task.assigned_execution_id !== execution.execution_id ? "assigned execution" : null,
    ].filter((value): value is string => value !== null);
    if (mismatches.length > 0) throw new Error(`evidence execution is not authoritative: ${mismatches.join(", ")}`);
  }

  private assertUnusedCandidateExecution(executionId: string): void {
    if (this.candidateExecutionIds.has(executionId))
      throw new Error(`historical execution ${executionId} already recorded candidate evidence`);
  }

  private assertUnusedEvidenceExecution<T extends { executionId: string }>(
    executionId: string,
    existing: IterableIterator<T>,
  ): void {
    if ([...existing].some((evidence) => evidence.executionId === executionId))
      throw new Error(`historical execution ${executionId} already recorded evidence`);
  }

  private assertValidationEvidence(raw: ValidationEvidence): void {
    this.assertEvidenceProvenance(raw, "validation");
    if (!raw.command.trim() || !raw.profile.trim() || !Number.isInteger(raw.exitCode))
      throw new Error("malformed validation evidence");
    validateAcceptanceResults(raw.acceptanceResults, raw.identity.acceptanceIds);
  }

  private assertReviewEvidence(raw: ReviewEvidence): void {
    this.assertEvidenceProvenance(raw, "review");
    if (!raw.reviewerSessionId.trim() || !raw.model.trim() || !raw.provider.trim())
      throw new Error("malformed review evidence identity");
    if (!Array.isArray(raw.findings) || raw.findings.some((finding) => !finding.summary?.trim()))
      throw new Error("malformed review findings");
    validateAcceptanceResults(raw.acceptanceResults, raw.identity.acceptanceIds);
  }

  private quarantineEvidence(missionId: string, error: unknown): void {
    const diagnostics = this.evidenceReplayErrors.get(missionId) ?? [];
    diagnostics.push(error instanceof Error ? error.message : String(error));
    this.evidenceReplayErrors.set(missionId, diagnostics);
  }

  private freshEvidenceTimestamp(raw: {
    missionId: string;
    identityHash: string;
    recordedAt: string;
  }): string {
    const latestInvalidation = this.listEvidenceInvalidations(raw.missionId)
      .filter((entry) => hashCandidateEvidenceIdentity(entry.identity) === raw.identityHash)
      .reduce((latest, entry) => Math.max(latest, Date.parse(entry.invalidatedAt)), Number.NEGATIVE_INFINITY);
    const requested = Date.parse(raw.recordedAt);
    const now = Date.now();
    return new Date(Math.max(Number.isFinite(requested) ? requested : now, now, latestInvalidation + 1)).toISOString();
  }

  private invalidateCurrentCandidate(missionId: string, reason: string): void {
    for (const current of this.listCandidates(missionId)) this.invalidateCandidate(current, reason);
  }

  invalidateRepositoryEvidence(missionId: string, repoId: string, reason: string): void {
    const current = this.candidates.get(candidateKey(missionId, repoId));
    if (current) this.invalidateCandidate(current, reason);
  }

  invalidateRepositoryReviewEvidence(missionId: string, repoId: string, reason: string): void {
    const current = this.candidates.get(candidateKey(missionId, repoId));
    if (!current) return;
    this.invalidateEvidence({
      invalidationId: id("EI"),
      missionId,
      identity: current.identity,
      reason,
      invalidatedAt: new Date().toISOString(),
      scope: "review",
    });
  }

  private invalidateCandidate(current: CandidateRevision, reason: string): void {
    this.invalidateEvidence({
      invalidationId: id("EI"),
      missionId: current.missionId,
      identity: current.identity,
      reason,
      invalidatedAt: new Date().toISOString(),
      scope: "all",
    });
  }

  listEvidenceInvalidations(missionId?: string): EvidenceInvalidation[] {
    return [...this.evidenceInvalidations.values()]
      .filter((invalidation) => (missionId ? invalidation.missionId === missionId : true))
      .map(copyEvidenceInvalidation);
  }

  getEvidenceInvalidation(invalidationId: string): EvidenceInvalidation | undefined {
    const invalidation = this.evidenceInvalidations.get(invalidationId);
    return invalidation ? copyEvidenceInvalidation(invalidation) : undefined;
  }

  // ── Optional GitHub linkage (T05) ────────────────────────────────────────────

  /** Record (or re-record) an explicit link. Idempotent: an identical active link emits nothing. */
  recordGithubLink(record: GithubLinkRecord): GithubLinkRecord {
    if (!this.missions.has(record.missionId)) throw new Error(`unknown mission ${record.missionId}`);
    const existing = this.githubLinks.get(record.linkId);
    if (existing && existing.status === "active" && record.status === "active") return structuredClone(existing);
    const copy = structuredClone(record);
    this.githubLinks.set(copy.linkId, copy);
    this.emit("github.link_recorded", copy.missionId, { actor: "system", link: copy });
    return structuredClone(copy);
  }

  /** Record a SUGGESTION (never a link). Idempotent per (mission, subject, target); skipped when already linked. */
  suggestGithubLink(suggestion: GithubLinkSuggestion): GithubLinkSuggestion | undefined {
    if (!this.missions.has(suggestion.missionId)) throw new Error(`unknown mission ${suggestion.missionId}`);
    if (this.githubSuggestions.has(suggestion.suggestionId)) return undefined;
    const linked = this.githubLinks.get(linkIdFor(suggestion.missionId, suggestion.subject, suggestion.target));
    if (linked && linked.status === "active") return undefined;
    const copy = structuredClone({ ...suggestion, state: "pending" as const });
    this.githubSuggestions.set(copy.suggestionId, copy);
    this.emit("github.link_suggested", copy.missionId, { actor: "system", suggestion: copy });
    return structuredClone(copy);
  }

  resolveGithubSuggestion(
    suggestionId: string,
    resolution: "confirmed" | "dismissed",
    actor: "user" | "system" = "user",
  ): boolean {
    const existing = this.githubSuggestions.get(suggestionId);
    if (!existing || existing.state !== "pending") return false;
    existing.state = resolution;
    this.emit("github.suggestion_resolved", existing.missionId, { actor, suggestionId, resolution });
    return true;
  }

  /** Apply a reconciliation correction. Returns false (and emits nothing) when it would change nothing. */
  correctGithubLink(linkId: string, patch: GithubLinkPatch, reason: string): boolean {
    const existing = this.githubLinks.get(linkId);
    if (!existing) return false;
    const next = applyGithubLinkPatch(existing, patch);
    if (JSON.stringify(next) === JSON.stringify(existing)) return false;
    this.githubLinks.set(linkId, next);
    this.emit("github.link_corrected", existing.missionId, {
      actor: "system",
      linkId,
      patch: structuredClone(patch),
      reason,
    });
    return true;
  }

  /** Signal that a PR head moved so evidence bound to the old SHA is stale (consumed by T06). Idempotent. */
  recordGithubStale(signal: GithubStaleSignal): boolean {
    if (!this.missions.has(signal.missionId)) throw new Error(`unknown mission ${signal.missionId}`);
    if (this.githubStaleSignals.has(signal.signalId)) return false;
    const copy = structuredClone(signal);
    this.githubStaleSignals.set(copy.signalId, copy);
    this.emit("github.evidence_stale", copy.missionId, { actor: "system", signal: copy });
    return true;
  }

  listGithubLinks(missionId?: string): GithubLinkRecord[] {
    return [...this.githubLinks.values()]
      .filter((l) => !missionId || l.missionId === missionId)
      .map((l) => structuredClone(l));
  }

  getGithubLink(linkId: string): GithubLinkRecord | undefined {
    const link = this.githubLinks.get(linkId);
    return link ? structuredClone(link) : undefined;
  }

  listGithubSuggestions(missionId?: string): GithubLinkSuggestion[] {
    return [...this.githubSuggestions.values()]
      .filter((s) => !missionId || s.missionId === missionId)
      .map((s) => structuredClone(s));
  }

  getGithubSuggestion(suggestionId: string): GithubLinkSuggestion | undefined {
    const s = this.githubSuggestions.get(suggestionId);
    return s ? structuredClone(s) : undefined;
  }

  /**
   * The durable reaction to a stale-evidence signal: a re-review of the new head was requested. Idempotent on the
   * signal id, so a repeated reconcile tick never requests twice. Returns false when already recorded.
   */
  recordGithubRereview(request: GithubRereviewRequest): boolean {
    if (!this.missions.has(request.missionId)) throw new Error(`unknown mission ${request.missionId}`);
    if (this.githubRereviews.has(request.signalId)) return false;
    return this.writeGithubRereview(request);
  }

  /** Replace the record of a request (an in-flight marker, a retry outcome). Replay keeps the last write. */
  updateGithubRereview(request: GithubRereviewRequest): boolean {
    if (!this.githubRereviews.has(request.signalId)) return false;
    return this.writeGithubRereview(request);
  }

  getGithubRereview(signalId: string): GithubRereviewRequest | undefined {
    const r = this.githubRereviews.get(signalId);
    return r ? structuredClone(r) : undefined;
  }

  private writeGithubRereview(request: GithubRereviewRequest): boolean {
    const copy = structuredClone(request);
    this.githubRereviews.set(copy.signalId, copy);
    this.emit("github.rereview_requested", copy.missionId, { actor: "system", request: copy });
    return true;
  }

  /**
   * The merge-gate decision for a PR, with a revision that moves only when (head, decision) CHANGES. The revision
   * goes into the lineage event ids: a replay of the same decision dedupes, a flip (merge -> wait -> merge) is a new
   * event, so Herdr's final state follows Pi's. Returns the current record and what it replaced.
   */
  recordGithubGate(
    missionId: string,
    target: string,
    head: string,
    decision: string,
  ): {
    gate: GithubGateDecision;
    previous: GithubGateDecision | undefined;
  } {
    const previous = this.githubGates.get(target);
    if (previous && previous.head === head && previous.decision === decision)
      return { gate: structuredClone(previous), previous: structuredClone(previous) };
    const gate: GithubGateDecision = { missionId, target, head, decision, revision: (previous?.revision ?? 0) + 1 };
    this.githubGates.set(target, gate);
    this.emit("github.gate_decided", missionId, { actor: "system", gate: structuredClone(gate) });
    return { gate: structuredClone(gate), previous: previous ? structuredClone(previous) : undefined };
  }

  /** What the plan CLI last projected for a mission (so a re-plan can withdraw what the new plan dropped). */
  getDagProjection(missionId: string): DagProjection | undefined {
    const d = this.dagProjections.get(missionId);
    return d ? structuredClone(d) : undefined;
  }

  recordDagProjection(projection: DagProjection): void {
    this.dagProjections.set(projection.missionId, structuredClone(projection));
    this.emit("dag.projected", projection.missionId, { actor: "system", projection: structuredClone(projection) });
  }

  listGithubRereviews(missionId?: string): GithubRereviewRequest[] {
    return [...this.githubRereviews.values()]
      .filter((r) => !missionId || r.missionId === missionId)
      .map((r) => structuredClone(r));
  }

  listGithubStaleSignals(missionId?: string): GithubStaleSignal[] {
    return [...this.githubStaleSignals.values()]
      .filter((s) => !missionId || s.missionId === missionId)
      .map((s) => structuredClone(s));
  }

  transitionMissionLease(transition: LeaseTransition, lease: MissionLease): MissionLease {
    this.applyLeaseTransition(transition, "mission", lease);
    return { ...lease };
  }

  getMissionLease(missionId: string): MissionLease | undefined {
    const lease = this.missionLeases.get(missionId);
    return lease ? { ...lease } : undefined;
  }

  getLatestMissionLease(missionId: string): MissionLease | undefined {
    const lease = this.missionLeaseEpochs.get(missionId);
    return lease ? { ...lease } : undefined;
  }

  transitionRepositoryLease(transition: LeaseTransition, lease: RepositoryLease): RepositoryLease {
    this.applyLeaseTransition(transition, "repository", lease);
    return { ...lease };
  }

  listRepositoryLeases(missionId?: string): RepositoryLease[] {
    return [...this.repositoryLeases.values()]
      .filter((lease) => (missionId ? lease.missionId === missionId : true))
      .map((lease) => ({ ...lease }));
  }

  getRepositoryLease(missionId: string, repoId: string): RepositoryLease | undefined {
    const lease = this.repositoryLeases.get(repoId);
    return lease?.missionId === missionId ? { ...lease } : undefined;
  }

  getRepositoryLeaseByRepoId(repoId: string): RepositoryLease | undefined {
    const lease = this.repositoryLeases.get(repoId);
    return lease ? { ...lease } : undefined;
  }

  getLatestRepositoryLease(repoId: string): RepositoryLease | undefined {
    const lease = this.repositoryLeaseEpochs.get(repoId);
    return lease ? { ...lease } : undefined;
  }

  /**
   * Apply events other sessions appended to this namespace since the last
   * read (per-session streams). A no-op for single-stream backends. Returns how
   * many events were applied.
   */
  syncExternal(): number {
    const backend = this.backend as EventStoreBackend & { refresh?: () => StoredEvent[] };
    const fresh = backend.refresh?.() ?? [];
    for (const event of fresh) this.apply(fromStored(event));
    return fresh.length;
  }

  /**
   * Resolve a mission for a MUTATION, applying what other sessions appended to
   * this namespace first (#427).
   *
   * The live projection is not the authority — the appended events are. Observed
   * on a shared dev box: `mission status/resume MSN-J9sycT` answered "Unknown
   * mission" from the session that had just run it, while the per-session streams
   * replayed that mission perfectly. A mutation path that declares a mission
   * unknown without this re-read strands work the durable log still describes.
   *
   * Deliberately not used by ordinary reads: `refresh()` re-scans stream files,
   * so hot read paths keep the projection and the tool layer's cached durable
   * lookup instead.
   */
  resolveMission(missionId: string): Mission | undefined {
    const known = this.getMission(missionId);
    if (known) return known;
    this.syncExternal();
    return this.getMission(missionId);
  }

  /** Local takeover is permitted only while this process owns the JSONL writer boundary. */
  hasExclusiveWriterAuthority(): boolean {
    const backend = this.backend as EventStoreBackend & {
      ownsWriterLock?: () => boolean;
    };
    return backend.ownsWriterLock?.() ?? false;
  }

  private applyLeaseTransition(
    transition: LeaseTransition,
    scope: "mission" | "repository",
    lease: MissionLease | RepositoryLease,
  ): void {
    if (!this.missions.has(lease.missionId)) throw new Error(`unknown mission ${lease.missionId}`);
    if ((transition === "fenced" || transition === "expired") && !this.holdsLeaseEpoch(scope, lease)) {
      // Fencing or expiring a lease that is no longer held changes nothing, so
      // it must not cost a durable event (recovery loops re-fence endlessly).
      return;
    }
    if (scope === "mission") {
      const prior = this.missionLeaseEpochs.get(lease.missionId);
      if (prior && prior.generation !== lease.generation) {
        this.invalidateCurrentCandidate(lease.missionId, "mission generation changed");
      }
      this.missionLeaseEpochs.set(lease.missionId, { ...lease });
      if (transition === "expired" || transition === "fenced") this.missionLeases.delete(lease.missionId);
      else this.missionLeases.set(lease.missionId, { ...lease });
    } else {
      const repositoryLease = lease as RepositoryLease;
      this.repositoryLeaseEpochs.set(repositoryLease.repoId, {
        ...repositoryLease,
      });
      if (transition === "expired" || transition === "fenced") this.repositoryLeases.delete(repositoryLease.repoId);
      else
        this.repositoryLeases.set(repositoryLease.repoId, {
          ...repositoryLease,
        });
    }
    this.emit(`lease.${transition}`, lease.missionId, {
      actor: "system",
      scope,
      lease,
    });
  }

  /** Whether this exact lease epoch is the one currently held for its resource. */
  private holdsLeaseEpoch(scope: "mission" | "repository", lease: MissionLease | RepositoryLease): boolean {
    const held =
      scope === "mission"
        ? this.missionLeases.get(lease.missionId)
        : this.repositoryLeases.get((lease as RepositoryLease).repoId);
    return held !== undefined && held.generation === lease.generation && held.fencingToken === lease.fencingToken;
  }

  resumeMission(
    missionId: string,
    reason: string,
    origin: NonNullable<MissionResumption["origin"]>,
  ): MissionResumption {
    if (!this.missions.has(missionId)) throw new Error(`unknown mission ${missionId}`);
    const currentLease = this.missionLeases.get(missionId);
    if (currentLease) {
      this.applyLeaseTransition("fenced", "mission", currentLease);
      for (const repository of this.listRepositoryLeases(missionId)) {
        this.applyLeaseTransition("fenced", "repository", repository);
      }
    }
    const resumption = {
      missionId,
      reason,
      resumedAt: new Date().toISOString(),
      generation: (this.listMissionResumptions(missionId).at(-1)?.generation ?? 0) + 1,
      stopGeneration: this.listMissionStops(missionId).at(-1)?.generation ?? 0,
      origin,
    };
    this.missionResumptions.push(resumption);
    this.emit("mission.resumed", missionId, { actor: "system", resumption });
    return { ...resumption };
  }

  /** Conditional automatic resumption; operator intent is checked at the durable append boundary. */
  resumeMissionIfCurrent(
    missionId: string,
    reason: string,
    expected: MissionRevisionFence,
    selectedModel?: OperatorModelPin,
    canResume?: () => boolean,
  ): Promise<MissionResumption | undefined> {
    const operationKey = JSON.stringify([
      missionId,
      expected.revision,
      expected.status,
      expected.blockedEpisodeId,
      expected.resumptionGeneration,
    ]);
    const eligible = (store: MissionStore): boolean => {
      const mission = store.getMission(missionId);
      return (
        store.matchesMissionFence(missionId, expected) &&
        (!canResume || canResume()) &&
        (!selectedModel || !store.listExecutions(missionId).some((execution) => execution.status === "RUNNING")) &&
        !mission?.operator_paused_at &&
        !["WAITING_FOR_USER", "NEEDS_ATTENTION", "CANCELING"].includes(mission?.status ?? "") &&
        !store
          .listRecoveryDecisions(missionId)
          .some(
            (decision) =>
              (decision.resumptionGeneration ?? 0) === expected.resumptionGeneration &&
              decision.action === "WAIT_FOR_REQUIREMENT" &&
              ["planned", "started"].includes(decision.status),
          )
      );
    };
    const settle = this.emitChain.then(async () => {
      await this.drainPending();
      const durable = MissionStore.open(this.backend);
      if (!eligible(durable)) {
        for (const eventId of this.resumptionWriteFailures.get(operationKey) ?? [])
          this.clearPersistenceFailure(eventId);
        this.resumptionWriteFailures.delete(operationKey);
        return undefined;
      }
      if (!eligible(this)) return undefined;
      const resumption: MissionResumption = {
        missionId,
        reason,
        resumedAt: new Date().toISOString(),
        generation: expected.resumptionGeneration + 1,
        stopGeneration: durable.listMissionStops(missionId).at(-1)?.generation ?? 0,
        origin: "automatic",
      };
      const event: OrchestrationEvent = {
        event_id: id("oevt"),
        mission_id: missionId,
        timestamp: resumption.resumedAt,
        type: "mission.resumed",
        actor: "system",
        payload: { actor: "system", resumption, ...(selectedModel ? { selectedModel } : {}) },
      };
      try {
        const appended = await this.backend.appendConditionally(
          {
            event_id: event.event_id,
            timestamp: event.timestamp,
            type: event.type,
            project_id: null,
            run_id: missionId,
            worker_id: null,
            payload: event.payload,
          },
          () => eligible(this) && eligible(MissionStore.open(this.backend)),
          () => this.apply(event),
        );
        if (appended) {
          for (const eventId of this.resumptionWriteFailures.get(operationKey) ?? [])
            this.clearPersistenceFailure(eventId);
          this.resumptionWriteFailures.delete(operationKey);
          return { ...resumption };
        }
        return undefined;
      } catch (error) {
        const failed = this.resumptionWriteFailures.get(operationKey) ?? new Set<string>();
        failed.add(event.event_id);
        this.resumptionWriteFailures.set(operationKey, failed);
        this.recordPersistenceFailure(event, error);
        throw error;
      }
    });
    this.emitChain = settle.then(
      () => undefined,
      () => undefined,
    );
    return settle;
  }

  listMissionResumptions(missionId?: string): MissionResumption[] {
    return this.missionResumptions
      .filter((resumption) => (missionId ? resumption.missionId === missionId : true))
      .map((resumption) => ({ ...resumption }));
  }

  stopMission(
    missionId: string,
    input: Omit<
      MissionStop,
      | "missionId"
      | "stoppedAt"
      | "generation"
      | "resumptionGeneration"
      | "blockedEpisodeId"
      | "recoveryDeadline"
      | "settlementIdentity"
    >,
  ): MissionStop {
    const mission = this.missions.get(missionId);
    if (!mission) throw new Error(`unknown mission ${missionId}`);
    const resumptionGeneration = this.listMissionResumptions(missionId).at(-1)?.generation ?? 0;
    const deadlines = this.listRecoveryDecisions(missionId)
      .filter((decision) => (decision.resumptionGeneration ?? 0) === resumptionGeneration)
      .flatMap((decision) => (decision.deadline ? [decision.deadline] : []))
      .filter((deadline) => Number.isFinite(Date.parse(deadline)))
      .sort();
    const stop: MissionStop = {
      missionId,
      reason: input.reason,
      preservedWork: [...input.preservedWork],
      attemptedRecoveries: [...input.attemptedRecoveries],
      resumeCondition: input.resumeCondition,
      // #418: the queue state observed at park time rides with the stop, so a
      // mission parked hours ago can still tell the operator what the gateway said.
      ...(input.queue ? { queue: { ...input.queue } } : {}),
      stoppedAt: new Date().toISOString(),
      generation: (this.listMissionStops(missionId).at(-1)?.generation ?? 0) + 1,
      resumptionGeneration,
      blockedEpisodeId: mission.blocked_episode_id ?? null,
      recoveryDeadline: deadlines[0] ?? null,
    };
    this.missionStops.push(stop);
    this.emit("mission.stopped", missionId, { actor: "system", stop });
    return copyMissionStop(stop);
  }

  /**
   * Record an operator's scope statement for a mission (#629). The mission's own
   * `user_request` is never rewritten — see MissionScopeSupplement in types.ts.
   */
  recordScopeSupplement(missionId: string, text: string, actor = "operator"): MissionScopeSupplement {
    const mission = this.missions.get(missionId);
    if (!mission) throw new Error(`unknown mission ${missionId}`);
    const statement = String(text).trim();
    if (!statement) throw new Error("scope supplement must not be empty");
    if (statement.length > 65_536) throw new Error("scope supplement exceeds 65536 characters");
    const supplement: MissionScopeSupplement = { missionId, text: statement, at: new Date().toISOString() };
    this.scopeSupplements.push(structuredClone(supplement));
    this.emit("mission.scope_supplemented", missionId, { actor, supplement }, supplement.at);
    return structuredClone(supplement);
  }

  listScopeSupplements(missionId: string): MissionScopeSupplement[] {
    return this.scopeSupplements
      .filter((entry) => entry.missionId === missionId)
      .map((entry) => structuredClone(entry));
  }

  /**
   * The request to resolve for a mission: what the user asked for, plus every
   * scope statement the operator added afterwards. With none it returns exactly
   * the mission's own request — nothing is invented.
   */
  effectiveRequest(missionId: string): string {
    const mission = this.missions.get(missionId);
    if (!mission) throw new Error(`unknown mission ${missionId}`);
    const supplements = this.listScopeSupplements(missionId);
    if (!supplements.length) return mission.user_request;
    return [mission.user_request, ...supplements.map((entry) => entry.text)].join("\n\n");
  }

  /** Settle an exact durable mission snapshot once across every store sharing the backend. */
  stopMissionIfCurrent(
    missionId: string,
    input: Omit<
      MissionStop,
      | "missionId"
      | "stoppedAt"
      | "generation"
      | "resumptionGeneration"
      | "blockedEpisodeId"
      | "recoveryDeadline"
      | "settlementIdentity"
    >,
    expected: MissionRevisionFence,
  ): Promise<MissionStop | undefined> {
    const settle = this.emitChain.then(async () => {
      await this.drainPending();

      const durableBefore = MissionStore.open(this.backend);
      const existingBefore = durableBefore.currentStopForGeneration(missionId, expected.resumptionGeneration);
      if (existingBefore) {
        return settlementIdentityMatches(existingBefore.settlementIdentity, expected)
          ? copyMissionStop(existingBefore)
          : undefined;
      }
      if (!durableBefore.matchesMissionFence(missionId, expected)) return undefined;

      const deadlines = durableBefore
        .listRecoveryDecisions(missionId)
        .filter((decision) => (decision.resumptionGeneration ?? 0) === expected.resumptionGeneration)
        .flatMap((decision) => (decision.deadline ? [decision.deadline] : []))
        .filter((deadline) => Number.isFinite(Date.parse(deadline)))
        .sort();
      const stop: MissionStop = {
        missionId,
        reason: input.reason,
        preservedWork: [...input.preservedWork],
        attemptedRecoveries: [...input.attemptedRecoveries],
        resumeCondition: input.resumeCondition,
        ...(input.queue ? { queue: { ...input.queue } } : {}),
        stoppedAt: new Date().toISOString(),
        generation: (durableBefore.listMissionStops(missionId).at(-1)?.generation ?? 0) + 1,
        resumptionGeneration: expected.resumptionGeneration,
        blockedEpisodeId: expected.blockedEpisodeId,
        recoveryDeadline: deadlines[0] ?? null,
        settlementIdentity: { ...expected },
      };
      const payload = structuredClone({ actor: "system", stop });
      const event: OrchestrationEvent = {
        event_id: id("oevt"),
        mission_id: missionId,
        timestamp: stop.stoppedAt,
        type: "mission.stopped",
        actor: "system",
        payload,
      };
      const stored: StoredEvent = {
        event_id: event.event_id,
        timestamp: event.timestamp,
        type: event.type,
        project_id: null,
        run_id: missionId,
        worker_id: null,
        payload,
      };
      let committedByAnotherStore: MissionStop | undefined;
      let appended: StoredEvent | undefined;
      try {
        appended = await this.backend.appendConditionally(
          stored,
          () => {
            const durableCurrent = MissionStore.open(this.backend);
            const existing = durableCurrent.currentStopForGeneration(missionId, expected.resumptionGeneration);
            if (existing) {
              if (settlementIdentityMatches(existing.settlementIdentity, expected)) {
                committedByAnotherStore = existing;
              }
              return false;
            }
            return durableCurrent.matchesMissionFence(missionId, expected);
          },
          () => this.apply(event),
        );
      } catch (error) {
        this.recordPersistenceFailure(event, error);
        throw error;
      }
      if (appended) {
        this.clearPersistenceFailure(event.event_id);
        return copyMissionStop(stop);
      }
      return committedByAnotherStore ? copyMissionStop(committedByAnotherStore) : undefined;
    });
    this.emitChain = settle.then(
      () => undefined,
      () => undefined,
    );
    return settle;
  }

  private currentStopForGeneration(missionId: string, resumptionGeneration: number): MissionStop | undefined {
    return this.missionStops
      .filter((stop) => stop.missionId === missionId && stop.resumptionGeneration === resumptionGeneration)
      .at(-1);
  }

  private matchesMissionFence(missionId: string, expected: MissionRevisionFence): boolean {
    const mission = this.missions.get(missionId);
    const currentGeneration =
      this.missionResumptions.filter((resumption) => resumption.missionId === missionId).at(-1)?.generation ?? 0;
    return (
      !!mission &&
      !["COMPLETE", "FAILED", "CANCELED"].includes(mission.status) &&
      currentGeneration === expected.resumptionGeneration &&
      mission.revision === expected.revision &&
      mission.status === expected.status &&
      (mission.blocked_episode_id ?? null) === expected.blockedEpisodeId
    );
  }

  listMissionStops(missionId?: string): MissionStop[] {
    return this.missionStops.filter((stop) => (missionId ? stop.missionId === missionId : true)).map(copyMissionStop);
  }

  // ── Autonomous spec approval records ────────────────────────────────────

  // ── Plan revisions, review policy and decisions (T03) ─────────────────

  appendPlanRevision(record: import("../plan/planRecords.ts").PlanRevisionRecord): void {
    this.apply(this.emit("plan.revision", record.missionId, { actor: "system", record }));
  }

  appendPlanPolicy(record: import("../plan/planRecords.ts").PlanPolicyRecord): void {
    this.apply(this.emit("plan.policy", record.missionId, { actor: "system", record }));
  }

  appendPlanDecision(record: import("../plan/planRecords.ts").PlanDecisionRecord): void {
    this.apply(this.emit("plan.decision", record.missionId, { actor: "system", record }));
  }

  listPlanRevisions(missionId: string): import("../plan/planRecords.ts").PlanRevisionRecord[] {
    return this.planRevisions.filter((r) => r.missionId === missionId).map((r) => structuredClone(r));
  }

  listPlanPolicies(missionId: string): import("../plan/planRecords.ts").PlanPolicyRecord[] {
    return this.planPolicies.filter((r) => r.missionId === missionId).map((r) => structuredClone(r));
  }

  listPlanDecisions(missionId: string): import("../plan/planRecords.ts").PlanDecisionRecord[] {
    return this.planDecisions.filter((r) => r.missionId === missionId).map((r) => structuredClone(r));
  }

  appendSpecStage(stage: import("./specApproval.ts").SpecStageAttempt): void {
    this.apply(this.emit("spec.stage", stage.missionId, { actor: "system", stage }));
  }

  appendSpecRevision(revision: import("./specApproval.ts").MissionSpecRevision): void {
    this.apply(this.emit("spec.revision", revision.missionId, { actor: "system", revision }));
  }

  appendSpecReview(review: import("./specApproval.ts").SpecReviewEvidence): void {
    this.apply(this.emit("spec.review", review.missionId, { actor: "system", review }));
  }

  appendSpecApproval(approval: import("./specApproval.ts").SpecApproval): void {
    this.apply(this.emit("spec.approval", approval.missionId, { actor: "system", approval }));
  }

  /** Durable invalidation event carrying the prior approval ID + new fencing identity. */
  invalidateSpecApproval(missionId: string, approvalId: string, reason: string, fencingToken: number): void {
    this.apply(
      this.emit("spec.invalidation", missionId, {
        actor: "system",
        invalidation: { missionId, approvalId, reason, fencingToken },
      }),
    );
  }

  appendSpecMaterialization(
    missionId: string,
    approvalId: string,
    semanticSpecHash: string,
    created: string[],
    reused: string[],
  ): void {
    this.apply(
      this.emit("spec.materialized", missionId, {
        actor: "system",
        materialization: { missionId, approvalId, semanticSpecHash, created, reused },
      }),
    );
  }

  getSpecRevision(missionId: string): import("./specApproval.ts").MissionSpecRevision | null {
    let latest: import("./specApproval.ts").MissionSpecRevision | null = null;
    for (const revision of this.specRevisions.values()) {
      if (revision.missionId !== missionId) continue;
      if (!latest || revision.revisionNumber > latest.revisionNumber) latest = revision;
    }
    return latest ? structuredClone(latest) : null;
  }

  getSpecReview(missionId: string): import("./specApproval.ts").SpecReviewEvidence | null {
    let latest: import("./specApproval.ts").SpecReviewEvidence | null = null;
    for (const review of this.specReviews.values()) {
      if (review.missionId !== missionId) continue;
      if (!latest || review.reviewedAt > latest.reviewedAt) latest = review;
    }
    return latest ? structuredClone(latest) : null;
  }

  getSpecApproval(missionId: string): import("./specApproval.ts").SpecApproval | null {
    const approval = this.specApprovals.get(missionId);
    return approval ? structuredClone(approval) : null;
  }

  listSpecStages(missionId: string): import("./specApproval.ts").SpecStageAttempt[] {
    return this.specStages.filter((stage) => stage.missionId === missionId).map((stage) => ({ ...stage }));
  }

  getSpecInvalidation(missionId: string): { approvalId: string; reason: string; fencingToken: number } | null {
    const invalidation = this.specInvalidations.get(missionId);
    return invalidation ? { ...invalidation } : null;
  }

  listSpecMaterializations(missionId: string): Array<{
    approvalId: string;
    semanticSpecHash: string;
    created: string[];
    reused: string[];
  }> {
    return this.specMaterializations
      .filter((materialization) => materialization.missionId === missionId)
      .map((materialization) => ({
        approvalId: materialization.approvalId,
        semanticSpecHash: materialization.semanticSpecHash,
        created: [...materialization.created],
        reused: [...materialization.reused],
      }));
  }
}

function candidateKey(missionId: string, repoId: string): string {
  return `${missionId}\u0000${repoId}`;
}

/** A caller-owned copy: no array or record in it aliases the store's state. */
function copyExecution(ex: Execution): Execution {
  return {
    ...ex,
    usage: structuredClone(ex.usage),
    logs: [...ex.logs],
    artifact_refs: [...ex.artifact_refs],
    ...(ex.recovered_merged ? { recovered_merged: ex.recovered_merged.map((r) => ({ ...r })) } : {}),
    ...(ex.reviewed_recovered ? { reviewed_recovered: [...ex.reviewed_recovered] } : {}),
    ...(ex.already_satisfied ? { already_satisfied: { ...ex.already_satisfied } } : {}),
  };
}

function copyMission(mission: Mission): Mission {
  return {
    ...mission,
    constraints: [...mission.constraints],
    acceptance_criteria: mission.acceptance_criteria.map((criterion) => ({
      ...criterion,
    })),
    task_ids: [...mission.task_ids],
    artifact_refs: [...mission.artifact_refs],
    decision_refs: [...mission.decision_refs],
    required_gates: [...mission.required_gates],
    ...(mission.operator_model_pin ? { operator_model_pin: { ...mission.operator_model_pin } } : {}),
  };
}

function copyTask(task: OrchestrationTask): OrchestrationTask {
  return {
    ...task,
    depends_on: [...task.depends_on],
    write_domains: [...task.write_domains],
    execution_requirements: structuredClone(task.execution_requirements),
    artifacts: [...task.artifacts],
    steer_requests: [...task.steer_requests],
    ...(task.acceptance_ids ? { acceptance_ids: [...task.acceptance_ids] } : {}),
    ...(task.deliverables ? { deliverables: [...task.deliverables] } : {}),
    ...(task.checkpoint_policy ? { checkpoint_policy: { ...task.checkpoint_policy } } : {}),
    ...(task.required_output_artifacts ? { required_output_artifacts: [...task.required_output_artifacts] } : {}),
    ...(task.recovery_authority ? { recovery_authority: { ...task.recovery_authority } } : {}),
  };
}

function copyWorkspaceManifest(manifest: WorkspaceManifest): WorkspaceManifest {
  return {
    ...manifest,
    authorizedRoots: manifest.authorizedRoots.map((root) => ({ ...root })),
    repositories: manifest.repositories.map((repository) => ({
      ...repository,
      writableDomains: [...repository.writableDomains],
    })),
    dependencyEdges: manifest.dependencyEdges.map((edge) => ({ ...edge })),
  };
}

function copyTaskCheckpoint(checkpoint: TaskCheckpoint): TaskCheckpoint {
  return {
    ...checkpoint,
    committedChanges: [...checkpoint.committedChanges],
    preservedUncommittedChanges: [...checkpoint.preservedUncommittedChanges],
    completedDeliverables: [...checkpoint.completedDeliverables],
    remainingDeliverables: [...checkpoint.remainingDeliverables],
    acceptanceIds: [...checkpoint.acceptanceIds],
    validationEvidenceRefs: [...checkpoint.validationEvidenceRefs],
    artifactRefs: [...checkpoint.artifactRefs],
    artifactHashes: [...checkpoint.artifactHashes],
    ...(checkpoint.handoff ? { handoff: structuredClone(checkpoint.handoff) } : {}),
  };
}

function copyFailureClassification(classification: FailureClassification): FailureClassification {
  return { ...classification, evidenceRefs: [...classification.evidenceRefs] };
}

function copyTaskSupersession(supersession: TaskSupersession): TaskSupersession {
  return {
    ...supersession,
    replacementTaskIds: [...supersession.replacementTaskIds],
    acceptanceIds: [...supersession.acceptanceIds],
    ...(supersession.expectedReplacementFingerprints
      ? {
          expectedReplacementFingerprints: {
            ...supersession.expectedReplacementFingerprints,
          },
        }
      : {}),
  };
}

function copyRecoveryDecision(decision: RecoveryDecision): RecoveryDecision {
  return {
    ...decision,
    ...(decision.startingCandidateContent
      ? { startingCandidateContent: { ...decision.startingCandidateContent } }
      : {}),
  };
}

function copyEvidenceInvalidation(invalidation: EvidenceInvalidation): EvidenceInvalidation {
  return {
    ...invalidation,
    identity: {
      ...invalidation.identity,
      acceptanceIds: [...invalidation.identity.acceptanceIds],
      artifactHashes: [...invalidation.identity.artifactHashes],
    },
  };
}

function copyEvidenceIdentity(identity: CandidateEvidenceIdentity): CandidateEvidenceIdentity {
  return {
    ...identity,
    acceptanceIds: [...identity.acceptanceIds],
    artifactHashes: [...identity.artifactHashes],
  };
}

function copyCandidateRevision(candidate: CandidateRevision): CandidateRevision {
  return {
    ...candidate,
    identity: copyEvidenceIdentity(candidate.identity),
    reconstructedFrom: candidate.reconstructedFrom ? { ...candidate.reconstructedFrom } : undefined,
  };
}

function copyValidationEvidence(evidence: ValidationEvidence): ValidationEvidence {
  return {
    ...evidence,
    identity: copyEvidenceIdentity(evidence.identity),
    testSummary: structuredClone(evidence.testSummary),
    acceptanceResults: evidence.acceptanceResults?.map((result) => ({
      ...result,
    })),
  };
}

function copyReviewEvidence(evidence: ReviewEvidence): ReviewEvidence {
  return {
    ...evidence,
    identity: copyEvidenceIdentity(evidence.identity),
    findings: evidence.findings.map((finding) => ({ ...finding })),
    acceptanceResults: evidence.acceptanceResults?.map((result) => ({
      ...result,
    })),
  };
}

function copyMissionStop(stop: MissionStop): MissionStop {
  return {
    ...stop,
    preservedWork: [...stop.preservedWork],
    attemptedRecoveries: [...stop.attemptedRecoveries],
    ...(stop.queue ? { queue: { ...stop.queue } } : {}),
    ...(stop.settlementIdentity ? { settlementIdentity: { ...stop.settlementIdentity } } : {}),
  };
}

function settlementIdentityMatches(actual: MissionStop["settlementIdentity"], expected: MissionRevisionFence): boolean {
  return (
    actual?.revision === expected.revision &&
    actual.status === expected.status &&
    actual.resumptionGeneration === expected.resumptionGeneration &&
    actual.blockedEpisodeId === expected.blockedEpisodeId
  );
}

function validateMissionUpdatePatch(patch: MissionUpdatePatch): MissionUpdatePatch {
  for (const key of Object.keys(patch)) {
    if (!MISSION_UPDATE_FIELDS.has(key as keyof MissionUpdatePatch)) {
      throw new Error(`unsupported mission update field ${key}`);
    }
  }
  return {
    ...(patch.constraints !== undefined ? { constraints: [...patch.constraints] } : {}),
    ...(patch.artifact_refs !== undefined ? { artifact_refs: [...patch.artifact_refs] } : {}),
    ...(patch.decision_refs !== undefined ? { decision_refs: [...patch.decision_refs] } : {}),
    ...(patch.required_gates !== undefined ? { required_gates: [...patch.required_gates] } : {}),
    ...(patch.operator_model_decided_at !== undefined
      ? {
          operator_model_decided_at:
            patch.operator_model_decided_at === null ? null : String(patch.operator_model_decided_at),
        }
      : {}),
    ...(patch.execution_mode !== undefined
      ? { execution_mode: { mode: String(patch.execution_mode.mode), reason: String(patch.execution_mode.reason) } }
      : {}),
    ...(patch.operator_paused_at !== undefined
      ? { operator_paused_at: patch.operator_paused_at === null ? null : String(patch.operator_paused_at) }
      : {}),
    ...(patch.operator_model_pin !== undefined
      ? {
          operator_model_pin: patch.operator_model_pin
            ? {
                provider: String(patch.operator_model_pin.provider),
                id: String(patch.operator_model_pin.id),
                set_at: String(patch.operator_model_pin.set_at),
                ...(patch.operator_model_pin.implicit === true ? { implicit: true as const } : {}),
              }
            : null,
        }
      : {}),
  };
}

function validateMissionTransitionOptions(options: MissionTransitionOptions): MissionTransitionOptions {
  for (const key of Object.keys(options)) {
    if (key !== "recoveryDecisionId") throw new Error(`unsupported mission transition option ${key}`);
  }
  if (options.recoveryDecisionId !== undefined && typeof options.recoveryDecisionId !== "string") {
    throw new Error("mission transition recoveryDecisionId must be a string");
  }
  return options.recoveryDecisionId === undefined ? {} : { recoveryDecisionId: options.recoveryDecisionId };
}

function validateTaskTransitionMetadata(metadata: TaskTransitionMetadata): TaskTransitionMetadata {
  for (const key of Object.keys(metadata)) {
    if (!TASK_TRANSITION_METADATA_FIELDS.has(key as keyof TaskTransitionMetadata)) {
      throw new Error(`unsupported task transition metadata field ${key}`);
    }
  }

  const copy: TaskTransitionMetadata = {};
  if (metadata.attempt !== undefined) {
    if (!Number.isInteger(metadata.attempt) || metadata.attempt < 0) {
      throw new Error("task transition attempt must be a non-negative integer");
    }
    copy.attempt = metadata.attempt;
  }
  if (metadata.assigned_execution_id !== undefined) {
    if (metadata.assigned_execution_id !== null && typeof metadata.assigned_execution_id !== "string") {
      throw new Error("task transition assigned_execution_id must be a string or null");
    }
    copy.assigned_execution_id = metadata.assigned_execution_id;
  }
  if (metadata.failure_reason !== undefined) {
    if (typeof metadata.failure_reason !== "string") {
      throw new Error("task transition failure_reason must be a string");
    }
    copy.failure_reason = metadata.failure_reason;
  }
  return copy;
}
