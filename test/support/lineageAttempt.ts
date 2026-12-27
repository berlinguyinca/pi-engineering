import type { LineageEmitter } from "../../src/runtime/herdr/lineage.ts";

/** Reports one worker attempt to an emitter: the logical agent is the task, every run of it is an attempt. */
export class LineageAttempt {
  readonly scope: { agent: string; attempt: string; missionId: string | null; taskId: string };
  private readonly emitter: LineageEmitter;
  private session: string | null = null;
  private checkpoints = 0;

  constructor(
    emitter: LineageEmitter,
    ids: { agent: string; attempt: string; missionId?: string; role?: string; parentAgent?: string },
  ) {
    this.emitter = emitter;
    this.scope = { agent: ids.agent, attempt: ids.attempt, missionId: ids.missionId ?? null, taskId: ids.agent };
    emitter.workerSpawned({
      ...this.scope,
      role: ids.role ?? "implementer",
      parentAgent: ids.parentAgent,
      transition: `created:${ids.attempt}`,
    });
    this.state("running");
  }

  state(state: "running" | "done" | "failed"): void {
    this.emitter.attemptState(this.scope, state, state === "running" ? "start" : "end");
    if (state !== "running") this.emitter.agentState(this.scope, state, `end:${this.scope.attempt}`);
  }

  /** The model session now serving the attempt; a different one than before is a rollover. */
  onSession(next: string): void {
    const previous = this.session;
    this.session = next;
    if (previous)
      this.emitter.sessionRolledOver({
        ...this.scope,
        fromSession: previous,
        toSession: next,
        transition: `${previous}>${next}`,
      });
    else this.emitter.sessionAttached({ ...this.scope, session: next, transition: `attach:${next}` });
  }

  checkpoint(checkpointId: string, commit: string): void {
    this.emitter.checkpointVerified({ ...this.scope, checkpointId, commit, sequence: ++this.checkpoints });
  }
}
