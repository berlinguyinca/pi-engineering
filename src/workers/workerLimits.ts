/** Worker time limits, shared by every path that runs a worker. */

/** setTimeout fires immediately for longer delays. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Default inactivity window: one full hour with no sign of life at all. */
export const DEFAULT_WORKER_INACTIVITY_MS = 60 * 60_000;

/**
 * OPT-IN execution wall-clock limit in ms, or undefined (the default): no
 * execution has a maximum duration. Fixed windows (10, then 30 minutes) killed
 * healthy workers mid-task far more often than they caught hung ones — a task
 * that takes eight hours takes eight hours. Hung workers are caught by the
 * inactivity watchdog instead (`workerInactivityMs`). An operator who really
 * wants a ceiling sets `PI_ENGINEERING_WORKER_TIMEOUT_MS`.
 */
export function workerTimeoutMs(): number | undefined {
  const env = Number.parseInt(process.env.PI_ENGINEERING_WORKER_TIMEOUT_MS ?? "", 10);
  // setTimeout fires IMMEDIATELY for delays above 2^31-1 ms, which would turn a
  // generous override into an instant abort.
  if (Number.isFinite(env) && env > 0) return Math.min(env, MAX_TIMER_MS);
  return undefined;
}

/**
 * How long an execution may show no activity at all before it is treated as
 * hung. Default one hour; `PI_ENGINEERING_WORKER_INACTIVITY_MS` overrides it.
 */
export function workerInactivityMs(): number {
  const env = Number.parseInt(process.env.PI_ENGINEERING_WORKER_INACTIVITY_MS ?? "", 10);
  if (Number.isFinite(env) && env > 0) return Math.min(env, MAX_TIMER_MS);
  return DEFAULT_WORKER_INACTIVITY_MS;
}
