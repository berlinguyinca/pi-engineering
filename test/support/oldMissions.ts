/**
 * Missions as an earlier version left them: recorded events in an `orchestration.jsonl` in the checkout, which the
 * runtime imports the first time it opens there. Call `writeOldMissions` before opening the runtime.
 */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { OldMissions } from "../../src/missions/OldMissions.ts";
import type { Mission, MissionExecution, MissionStatus, MissionTask } from "../../src/missions/types.ts";
import type { StoredEvent } from "../../src/platform/eventstore/backend.ts";
import { JsonlEventStore } from "../../src/platform/eventstore/jsonl.ts";

/** The events an earlier version recorded. */
export class OldMissionLog {
  readonly events: StoredEvent[] = [];

  event(type: string, payload: Record<string, unknown>, timestamp = new Date().toISOString()): void {
    this.events.push({
      event_id: `EVT-${randomUUID()}`,
      type,
      project_id: null,
      run_id: null,
      worker_id: null,
      timestamp,
      payload,
    });
  }

  status(missionId: string, status: MissionStatus): void {
    this.event("mission.updated", { mission_id: missionId, patch: { status } });
  }

  task(missionId: string, objective: string, extra: Partial<MissionTask> = {}): MissionTask {
    const task = {
      task_id: `TSK-${randomUUID().slice(0, 8)}`,
      mission_id: missionId,
      kind: "agent",
      role: "implementer",
      objective,
      status: "PENDING",
      depends_on: [],
      assigned_execution_id: null,
      attempt: 0,
      created_at: new Date().toISOString(),
      started_at: null,
      completed_at: null,
      ...extra,
    } as unknown as MissionTask;
    this.event("task.created", { task });
    return task;
  }

  failTask(taskId: string, reason: string): void {
    this.event("task.started", { task_id: taskId, status: "RUNNING" });
    this.event("task.failed", { task_id: taskId, status: "FAILED", failure_reason: reason });
  }

  execution(task: MissionTask, extra: Partial<MissionExecution> = {}): MissionExecution {
    const execution: MissionExecution = {
      execution_id: `EXE-${randomUUID().slice(0, 8)}`,
      task_id: task.task_id,
      mission_id: task.mission_id,
      backend: "agent",
      session_id: null,
      pid: null,
      worktree: null,
      model: null,
      thinking_level: null,
      started_at: null,
      ended_at: null,
      exit_status: null,
      usage: {},
      status: "PENDING",
      ...extra,
    };
    this.event("execution.created", { execution });
    return execution;
  }

  read(): OldMissions {
    return OldMissions.fromEvents(this.events);
  }
}

export async function writeOldMissions<T>(repo: string, write: (log: OldMissionLog) => T): Promise<T> {
  const dir = join(repo, ".pi-eng");
  await mkdir(dir, { recursive: true });
  const log = new OldMissionLog();
  const result = write(log);
  const backend = await JsonlEventStore.open(join(dir, "orchestration.jsonl"));
  await backend.appendAll(log.events);
  await backend.close();
  return result;
}

/** One mission with the given title; nothing else set. */
export function oldMission(log: OldMissionLog, repo: string, title: string, extra: Partial<Mission> = {}): Mission {
  const at = new Date().toISOString();
  const mission: Mission = {
    mission_id: `MSN-${randomUUID().slice(0, 8)}`,
    title,
    goal: title,
    repository: repo,
    base_ref: "",
    risk_profile: "low",
    workflow_class: "engineering",
    status: "NEW",
    created_at: at,
    updated_at: at,
    completed_at: null,
    failure_reason: null,
    parent_session_id: null,
    ...extra,
  };
  log.event("mission.created", { mission });
  return mission;
}
