/** The lifecycle steps the engine uses to cancel a mission. */
import type { MissionStore } from "./missionStore.ts";
import { canTransitionMission, canTransitionTask } from "./state.ts";
import type { Mission } from "./types.ts";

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
