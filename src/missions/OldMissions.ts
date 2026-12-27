/**
 * The missions earlier versions ran, rebuilt from their recorded events.
 *
 * Read only by construction: it takes events and has no method that writes. Events it does not need (leases of finished
 * work, specs, candidates, activity) are skipped. The objects returned are the reader's own copies of the events'
 * payloads; do not change them.
 */
import type { WorkspaceManifest } from "../core/workTypes.ts";
import type { GithubLinkPatch, GithubLinkRecord } from "../github/types.ts";
import type { StoredEvent } from "../platform/eventstore/backend.ts";
import type { HandoffRecord } from "../runtime/host/handoffKinds.ts";
import type {
  FailureClassification,
  Mission,
  MissionExecution,
  MissionFinding,
  MissionLease,
  MissionResumption,
  MissionStop,
  MissionTask,
  MissionValidation,
  RecoveryDecision,
  RepositoryLease,
} from "./types.ts";

type Payload = Record<string, unknown>;

export class OldMissions {
  private readonly missions = new Map<string, Mission>();
  private readonly tasks = new Map<string, MissionTask>();
  private readonly executions = new Map<string, MissionExecution>();
  private readonly findings = new Map<string, MissionFinding>();
  private readonly handoffs = new Map<string, HandoffRecord>();
  private readonly manifests = new Map<string, WorkspaceManifest>();
  private readonly classifications = new Map<string, FailureClassification>();
  private readonly recoveries = new Map<string, RecoveryDecision>();
  private readonly validations = new Map<string, MissionValidation>();
  private readonly githubLinks = new Map<string, GithubLinkRecord>();
  /** Last lease of each mission, kept after it ended. */
  private readonly missionLeases = new Map<string, MissionLease>();
  /** Repository leases that were never given back. */
  private readonly repositoryLeases = new Map<string, RepositoryLease>();
  private readonly stops: MissionStop[] = [];
  private readonly resumptions: MissionResumption[] = [];

  static fromEvents(events: Iterable<StoredEvent>): OldMissions {
    const old = new OldMissions();
    for (const event of events) old.apply(event.type, event.payload, event.timestamp);
    return old;
  }

  getMission(missionId: string): Mission | undefined {
    return this.missions.get(missionId);
  }

  listMissions(): Mission[] {
    return [...this.missions.values()];
  }

  getTask(taskId: string): MissionTask | undefined {
    return this.tasks.get(taskId);
  }

  listTasks(missionId?: string): MissionTask[] {
    return [...this.tasks.values()].filter((task) => !missionId || task.mission_id === missionId);
  }

  getExecution(executionId: string): MissionExecution | undefined {
    return this.executions.get(executionId);
  }

  listExecutions(missionId?: string): MissionExecution[] {
    return [...this.executions.values()].filter((execution) => !missionId || execution.mission_id === missionId);
  }

  listFindings(missionId: string): MissionFinding[] {
    return [...this.findings.values()].filter((finding) => finding.mission_id === missionId);
  }

  listHandoffRecords(missionId?: string): HandoffRecord[] {
    return [...this.handoffs.values()].filter((handoff) => !missionId || handoff.missionId === missionId);
  }

  getWorkspaceManifest(missionId: string): WorkspaceManifest | undefined {
    return this.manifests.get(missionId);
  }

  listFailureClassifications(missionId: string): FailureClassification[] {
    return ofMission(this.classifications.values(), missionId);
  }

  listRecoveryDecisions(missionId: string): RecoveryDecision[] {
    return ofMission(this.recoveries.values(), missionId);
  }

  listValidationEvidence(missionId: string): MissionValidation[] {
    return ofMission(this.validations.values(), missionId);
  }

  listGithubLinks(): GithubLinkRecord[] {
    return [...this.githubLinks.values()];
  }

  getLatestMissionLease(missionId: string): MissionLease | undefined {
    return this.missionLeases.get(missionId);
  }

  listRepositoryLeases(missionId: string): RepositoryLease[] {
    return ofMission(this.repositoryLeases.values(), missionId);
  }

  listMissionStops(missionId: string): MissionStop[] {
    return ofMission(this.stops, missionId);
  }

  listMissionResumptions(missionId: string): MissionResumption[] {
    return ofMission(this.resumptions, missionId);
  }

  private apply(type: string, p: Payload, at: string): void {
    switch (type) {
      case "mission.created":
        keep(this.missions, p.mission, "mission_id");
        break;
      case "mission.updated": {
        const mission = this.missions.get(String(p.mission_id));
        if (mission) Object.assign(mission, p.patch, { updated_at: at });
        break;
      }
      case "mission.completed":
      case "mission.failed": {
        const mission = this.missions.get(String(p.mission_id));
        if (!mission) break;
        mission.status = type === "mission.completed" ? "COMPLETE" : "FAILED";
        mission.completed_at = at;
        mission.updated_at = at;
        if (p.failure_reason) mission.failure_reason = String(p.failure_reason);
        break;
      }
      case "mission.resumed": {
        const resumption = p.resumption as MissionResumption | undefined;
        if (!resumption) break;
        this.resumptions.push({ ...resumption });
        const mission = this.missions.get(resumption.missionId);
        if (mission && p.selectedModel) mission.operator_model_pin = p.selectedModel as Mission["operator_model_pin"];
        break;
      }
      case "mission.stopped":
        if (p.stop) this.stops.push({ ...(p.stop as MissionStop) });
        break;
      case "task.created": {
        const task = keep(this.tasks, p.task, "task_id");
        const mission = task && this.missions.get(task.mission_id);
        if (mission) mission.updated_at = task.created_at;
        break;
      }
      case "task.ready":
      case "task.started":
      case "task.completed":
      case "task.failed":
      case "task.retried":
      case "task.canceled": {
        const task = this.tasks.get(String(p.task_id));
        if (!task) break;
        task.status = p.status as MissionTask["status"];
        if (task.status === "RUNNING") task.started_at = at;
        if (["SUCCEEDED", "FAILED", "CANCELED"].includes(task.status)) task.completed_at = at;
        assignDefined(task, p, ["attempt", "assigned_execution_id", "failure_reason"]);
        break;
      }
      case "task.authority_assigned": {
        const task = this.tasks.get(String(p.task_id));
        if (task) assignDefined(task, p, ["assigned_execution_id"]);
        break;
      }
      case "execution.created":
      case "execution.started":
      case "execution.completed":
      case "execution.failed":
      case "execution.canceled": {
        if (keep(this.executions, p.execution, "execution_id")) break;
        // Older events carry only what changed.
        const execution = this.executions.get(String(p.execution_id));
        if (!execution) break;
        execution.status = p.status as MissionExecution["status"];
        assignDefined(execution, p, ["exit_status", "ended_at"]);
        if (execution.status === "RUNNING") execution.started_at = at;
        break;
      }
      case "execution.gate_evidence_published":
        keep(this.executions, p.execution, "execution_id");
        keep(this.validations, p.validationEvidence, "evidenceId");
        break;
      case "execution.late_result_rejected":
      case "execution.orphaned":
      case "execution.reconciled":
        keep(this.executions, p.execution, "execution_id");
        break;
      case "evidence.validation_recorded":
        keep(this.validations, p.evidence, "evidenceId");
        break;
      case "finding.created":
        keep(this.findings, p.finding, "finding_id");
        break;
      case "finding.resolved": {
        const finding = this.findings.get(String(p.finding_id));
        if (finding) finding.status = "resolved";
        break;
      }
      case "workspace.authorized":
      case "workspace.rebound":
        keep(this.manifests, p.manifest, "missionId");
        break;
      case "handoff.created":
      case "handoff.transitioned":
        keep(this.handoffs, p.handoff, "id");
        break;
      case "failure.classified":
        keep(this.classifications, p.classification, "classificationId");
        break;
      case "recovery.planned":
      case "recovery.started":
      case "recovery.succeeded":
      case "recovery.failed":
      case "recovery.exhausted": {
        const decision = keep(this.recoveries, p.decision, "recoveryId");
        const mission = decision && this.missions.get(decision.missionId);
        if (mission) Object.assign(mission, p.mission_patch);
        break;
      }
      case "github.link_recorded":
        keep(this.githubLinks, p.link, "linkId");
        break;
      case "github.link_corrected": {
        const link = this.githubLinks.get(String(p.linkId));
        const patch = p.patch as GithubLinkPatch | undefined;
        if (!link || !patch) break;
        Object.assign(link, { ...patch, observed: { ...link.observed, ...patch.observed } });
        break;
      }
      case "lease.acquired":
      case "lease.renewed":
      case "lease.expired":
      case "lease.fenced":
        if (p.scope === "mission") keep(this.missionLeases, p.lease, "missionId");
        else if (p.scope === "repository") {
          const lease = keep(this.repositoryLeases, p.lease, "repoId");
          if (lease && (type === "lease.expired" || type === "lease.fenced"))
            this.repositoryLeases.delete(lease.repoId);
        }
        break;
    }
  }
}

function ofMission<T extends { missionId: string }>(items: Iterable<T>, missionId: string): T[] {
  return [...items].filter((item) => item.missionId === missionId);
}

/** Store a copy of a recorded object under its id; later events change the copy, never the event. */
function keep<T extends object>(into: Map<string, T>, value: unknown, idField: keyof T & string): T | undefined {
  const id = (value as Payload | undefined)?.[idField];
  if (typeof id !== "string") return undefined;
  const copy = { ...(value as T) };
  into.set(id, copy);
  return copy;
}

function assignDefined<T extends object>(target: T, from: Payload, fields: Array<keyof T & string>): void {
  for (const field of fields) if (from[field] !== undefined) target[field] = from[field] as T[typeof field];
}
