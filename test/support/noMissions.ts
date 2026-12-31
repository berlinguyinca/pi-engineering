import type { LineageEmitter } from "../../src/runtime/herdr/lineage.ts";

/** Drive every emitter transition with a caller that still holds a mission id. */
export function driveEveryTransition(emitter: LineageEmitter): void {
  const legacy = { missionId: "MSN-lin" };
  const ids = { ...legacy, agent: "a", attempt: "a.1", taskId: "t1" };
  emitter.workerSpawned({ ...ids, session: "s1", transition: "t" });
  emitter.surfaceState({ ...ids, surface: "pane", id: "p1" }, "open", "t");
  emitter.attemptState(ids, "done", "t");
  emitter.agentState(ids, "done", "t");
  emitter.sessionRolledOver({ ...ids, fromSession: "s1", toSession: "s2", transition: "r" });
  emitter.sessionAttached({ ...ids, session: "s3", transition: "a" });
  emitter.handoff({ ...legacy, id: "h1", kind: "context", fromSession: "s1", toSession: "s2", state: "committed" });
  emitter.checkpointVerified({ ...ids, checkpointId: "c1", sequence: 1 });
}
