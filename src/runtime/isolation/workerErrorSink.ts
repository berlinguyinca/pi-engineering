/**
 * Arms E06's capture seam with E05's durable sink.
 *
 * `PiWorkerExecutor` takes its occurrence writer as a factory, because a `SessionErrorWriter` binds
 * ONE stream while one executor serves many worker sessions — and the namespace that stream lives in
 * is only known after the runtime has resolved its binding, which is AFTER the executor was built.
 * This is the one place that turns a resolved namespace into that factory, so every production path
 * arms capture the same way instead of leaving the seam on `undefined` (which swallows the failure).
 *
 * A writer binds one stream, so the factory opens — or joins — the stream named by the request, and
 * falls back to the runtime's own session when the request carries no id of its own. The stream's
 * session id stays the store's: nothing here invents identity.
 */
import { dirname, join } from "node:path";
import type { ErrorOccurrenceWriter } from "../../workers/PiWorkerExecutor.ts";
import type { WorkerRequest } from "../../workers/WorkerExecutor.ts";
import { SessionEventStore } from "./SessionEventStore.ts";
import { createSessionErrorWriter } from "./SessionErrorWriter.ts";

export interface WorkerErrorSinkBinding {
  /** The namespace's event directory (`<state>/worktrees/<id>/events`, or its override/fallback). */
  eventsDir: string;
  /** Git worktree identity whose stream this is. */
  worktreeId: string;
  /** Project scope the writer cannot read off an occurrence (E02 has no project field). */
  projectId?: string | null;
  /** Stream for a request that carries no session id of its own. */
  sessionId: string;
}

/**
 * The factory `PiWorkerExecutor` needs: one occurrence sink per worker session, over the namespace
 * this runtime owns. A namespace this process cannot open yields no writer, which leaves capture
 * exactly as unarmed as it was — a stream failure must never reach the failure path being recorded.
 */
export function workerErrorSink(binding: WorkerErrorSinkBinding): (req: WorkerRequest) => ErrorOccurrenceWriter | undefined {
  return (req) => {
    try {
      const store = SessionEventStore.open({
        eventsDir: binding.eventsDir,
        sessionId: req.sessionId ?? binding.sessionId,
        worktreeId: binding.worktreeId,
        // The recovery dir is the namespace's, not the request's: a replay must come back to this
        // same worktree. It is the sibling of `events`, exactly as the runtime lays out a namespace.
        recoveryDir: join(dirname(binding.eventsDir), "recovery"),
      });
      return createSessionErrorWriter(store, {
        projectId: binding.projectId ?? null,
        runId: req.runId ?? null,
        // The precise worker when the request names one, else the role that failed.
        workerId: req.workItemId ?? req.role,
      });
    } catch {
      return undefined;
    }
  };
}
