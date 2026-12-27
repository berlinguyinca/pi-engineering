import type { WorkerRun } from "../workers/WorkerExecutor.ts";

/** The model or gateway was not usable: the work itself was not judged. */
export interface WorkOutage {
  /** The worker's failure marker, e.g. `transient:server_unavailable`. */
  marker: string;
  detail: string;
}

/** No model can be used until someone changes the configuration. */
const NO_MODEL = new Set(["no-model", "unknown-model"]);

/** The task does not fit the model: it needs splitting, not waiting. */
const TASK_TOO_BIG = new Set(["transient:context_overflow", "transient:compaction"]);

/**
 * The outage behind a failed worker run, or undefined when the run failed on its own account.
 *
 * Workers retry on their own before reporting `transient:<category>`, so another attempt right away is pointless.
 * Not an outage: a task that is too big for the model, and a timeout after the
 * worker had already been using tools.
 */
export function workOutage(run: WorkerRun): WorkOutage | undefined {
  if (run.result.status === "completed") return undefined;
  const marker = run.result.error ?? run.error ?? "";
  const outage = NO_MODEL.has(marker) || marker.startsWith("transient:");
  if (!outage || TASK_TOO_BIG.has(marker)) return undefined;
  if (marker === "transient:timeout" && (run.toolCalls ?? 0) > 0) return undefined;
  return { marker, detail: run.result.summary };
}
