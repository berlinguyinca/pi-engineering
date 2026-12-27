/** Listing old missions, and the lifecycle steps the engine uses to cancel one. */
import type { MissionStore } from "./missionStore.ts";
import { canTransitionMission, canTransitionTask } from "./state.ts";
import type { Mission, MissionStatus } from "./types.ts";

const TERMINAL: ReadonlySet<MissionStatus> = new Set(["COMPLETE", "FAILED", "CANCELED"]);

export interface MissionSelector {
  /** Workspace-manifest repository id the mission must be bound to. */
  repoId?: string;
  /** Only missions created strictly after this instant (ISO-8601). */
  createdAfter?: string;
  /** Explicit mission ids; combined with the other filters by AND. */
  missionIds?: string[];
  /** Include terminal missions in a listing (never cancelable). */
  includeTerminal?: boolean;
}

export interface MissionListing {
  missionId: string;
  status: MissionStatus;
  createdAt: string;
  repoIds: string[];
  title: string;
  terminal: boolean;
  stopped: boolean;
  resumeCondition: string | null;
}

/** Transition one mission to CANCELED through CANCELING where the lifecycle requires it. */
export function transitionMissionToCanceled(store: MissionStore, missionId: string): Mission {
  let mission = store.getMission(missionId);
  if (!mission) throw new Error(`unknown mission ${missionId}`);
  if (mission.status === "CANCELED") return mission;
  // A canceled mission is no longer paused; never report it as waiting.
  store.clearOperatorPause(missionId);
  if (mission.status === "PAUSED_INFRASTRUCTURE") {
    // Interrupted tasks were left resumable; an explicit cancel ends them.
    for (const task of store.listTasks(missionId)) {
      if (canTransitionTask(task.status, "CANCELED")) store.transitionTask(task.task_id, "CANCELED");
    }
  }
  if (canTransitionMission(mission.status, "CANCELING")) {
    mission = store.transitionMission(missionId, "CANCELING");
  }
  if (canTransitionMission(mission.status, "CANCELED")) {
    mission = store.transitionMission(missionId, "CANCELED");
  }
  return mission;
}

function missionRepoIds(store: MissionStore, missionId: string): string[] {
  return [...new Set(store.getWorkspaceManifest(missionId)?.repositories.map((repository) => repository.repoId) ?? [])];
}

function currentStop(store: MissionStore, missionId: string) {
  const generation = store.listMissionResumptions(missionId).at(-1)?.generation ?? 0;
  return store
    .listMissionStops(missionId)
    .filter((stop) => stop.resumptionGeneration === generation)
    .at(-1);
}

export function listMissions(store: MissionStore, selector: MissionSelector = {}): MissionListing[] {
  const after = selector.createdAfter ? Date.parse(selector.createdAfter) : null;
  if (after !== null && !Number.isFinite(after)) throw new Error(`invalid createdAfter ${selector.createdAfter}`);
  const ids = selector.missionIds?.length ? new Set(selector.missionIds) : null;
  return store
    .listMissions()
    .filter((mission) => (ids ? ids.has(mission.mission_id) : true))
    .filter((mission) => (after === null ? true : Date.parse(mission.created_at) > after))
    .filter((mission) => (selector.repoId ? missionRepoIds(store, mission.mission_id).includes(selector.repoId) : true))
    .filter((mission) => selector.includeTerminal || !TERMINAL.has(mission.status))
    .map((mission) => {
      const stop = currentStop(store, mission.mission_id);
      return {
        missionId: mission.mission_id,
        status: mission.status,
        createdAt: mission.created_at,
        repoIds: missionRepoIds(store, mission.mission_id),
        title: mission.title.split("\n")[0]!.slice(0, 120),
        terminal: TERMINAL.has(mission.status),
        stopped: !!stop,
        resumeCondition: stop?.resumeCondition ?? null,
      };
    });
}
