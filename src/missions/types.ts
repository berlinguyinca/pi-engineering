/**
 * What the event history of an old mission holds, as far as anything still reads it.
 *
 * Missions are retired: nothing creates or changes one. These types describe records written by earlier versions, so
 * optional fields are the ones some of those versions did not write.
 */
import type { OperatorModelPin, PlanTaskInput, RiskProfile, WorkflowClass } from "../core/workTypes.ts";

export type MissionStatus =
  | "NEW"
  | "CLASSIFYING"
  | "PLANNING"
  | "READY"
  | "QUEUED"
  | "STARTING"
  | "EXECUTING"
  | "INTEGRATING"
  | "VALIDATING"
  | "REVIEWING"
  | "REPAIRING"
  | "FINAL_VALIDATION"
  | "COMPLETE"
  | "WAITING_FOR_USER"
  | "WAITING_FOR_LLM"
  | "WAITING_FOR_CAPACITY"
  | "WAITING_FOR_GATEWAY"
  | "WAITING_FOR_MODEL"
  | "WAITING_FOR_TOOL"
  | "RECOVERING_CONTEXT"
  | "RECOVERING_PROCESS"
  | "PAUSED_INFRASTRUCTURE"
  | "NEEDS_ATTENTION"
  | "BLOCKED"
  | "CANCELING"
  | "CANCELED"
  | "FAILED";

export interface Mission {
  mission_id: string;
  title: string;
  goal: string;
  repository: string;
  base_ref: string;
  risk_profile: RiskProfile;
  workflow_class: WorkflowClass;
  status: MissionStatus;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  failure_reason: string | null;
  parent_session_id: string | null;
  operator_model_pin?: OperatorModelPin | null;
  operator_paused_at?: string | null;
  execution_mode?: { mode: string; reason: string };
}

export type MissionTaskStatus =
  | "PENDING"
  | "READY"
  | "RUNNING"
  | "WAITING"
  | "SUCCEEDED"
  | "FAILED"
  | "RETRYING"
  | "CANCELED"
  | "SKIPPED"
  | "BLOCKED";

export interface MissionTask extends Omit<PlanTaskInput, "task_id"> {
  task_id: string;
  mission_id: string;
  status: MissionTaskStatus;
  assigned_execution_id: string | null;
  attempt: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface MissionExecution {
  execution_id: string;
  task_id: string;
  mission_id: string;
  backend: "agent" | "process" | "review" | "integration" | "validation" | "research";
  session_id: string | null;
  pid: number | null;
  worktree: string | null;
  model: string | null;
  thinking_level: string | null;
  started_at: string | null;
  ended_at: string | null;
  exit_status: string | null;
  usage: Record<string, unknown>;
  status: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELED";
  error?: string;
}

export interface MissionFinding {
  finding_id: string;
  mission_id: string;
  category: string;
  summary: string;
  evidence: string | null;
  status: "open" | "accepted" | "resolved";
}

export interface FailureClassification {
  classificationId: string;
  missionId: string;
  taskId: string | null;
  executionId: string | null;
  category: string;
  evidenceRefs: string[];
  summary: string;
  classifiedAt: string;
}

export interface RecoveryDecision {
  recoveryId: string;
  missionId: string;
  classificationId: string;
  action: string;
  expectedMaterialChange: string;
  attempt: number;
  maxAttempts: number;
  nextActionAt: string;
  status: "planned" | "started" | "succeeded" | "failed" | "exhausted";
  decidedAt: string;
  operatorGuidance?: string;
  zeroToolWait?: { retries: number; cap: number; failureClass: string };
}

export interface MissionLease {
  missionId: string;
  generation: number;
  ownerId: string;
  acquiredAt: string;
}

export interface RepositoryLease extends MissionLease {
  repoId: string;
}

export interface MissionStop {
  missionId: string;
  reason: string;
  preservedWork: string[];
  resumeCondition: string;
  stoppedAt: string;
  resumptionGeneration: number;
}

export interface MissionResumption {
  missionId: string;
  generation: number;
}

/** Only the test summary of a validation run is still read. */
export interface MissionValidation {
  evidenceId: string;
  missionId: string;
  testSummary: Record<string, unknown>;
}

/** Category of the finding a planner recorded when it asked the operator to clarify the goal. */
export const PLANNER_CLARIFICATION_CATEGORY = "mission_planner_clarification";
