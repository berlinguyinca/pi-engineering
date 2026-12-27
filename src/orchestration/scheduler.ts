/**
 * Mission DAG scheduler (spec 02, spec 04).
 *
 * Runs a mission's tasks in dependency order with:
 *   - write-domain conflict detection (reuses `taskDag` scopesOverlap);
 *   - concurrency limits (global, per-role, per-repository);
 *   - retry with a failure classifier;
 *   - cancellation propagation;
 *   - background execution (the scheduler runs tasks as they become runnable,
 *     not in a single blocking top-to-bottom loop).
 *
 * A task becomes runnable when all deps are SUCCEEDED, no write-domain conflict
 * with an active mutator exists, and concurrency policy permits.
 */

import { formatWaitingFor } from "../gateway/admissionNotice.ts";
import { type GatewayCapacityIdentity, observedGatewayCapacity } from "../models/gatewayCatalog.ts";
import { CircuitBreaker } from "../resilience/circuitBreaker.ts";
import type { InfraErrorCategory } from "../resilience/classify.ts";
import { CATEGORY_TO_STATE } from "../resilience/classify.ts";
import {
  DEFAULT_GATEWAY_RESILIENCE,
  type GatewayResilienceConfig,
  resolveGatewayResilienceConfig,
} from "../resilience/config.ts";
import { type ProbeResult, type RecoveryProbe, healthyProbe } from "../resilience/probe.ts";
import { type RetryWindowState, recordProbe, startRetryWindow, windowOpen } from "../resilience/retryWindow.ts";
import { isPauseAbort } from "../runtime/interrupt.ts";
import {
  type ExecutionBroker,
  type ExecutionHandle,
  type ExecutionOutcome,
  type ExecutionRequestInput,
  INACTIVITY_MARKER,
} from "./broker.ts";
import {
  INTEGRATION_DOMAIN,
  InMemoryLaneCoordinator,
  LaneBlockedError,
  type LaneClaim,
  type LaneCoordinator,
  LaneIndexCorruptError,
  type LaneLease,
  laneDomainOverlap,
  laneDomainsOf,
} from "./lanes.ts";
import type { MissionStore } from "./missionStore.ts";
import { RepositoryLeasedError } from "./ownership.ts";
import type { DispatchAuthority } from "./ownership.ts";
import {
  FailureClassifier,
  type FailureEvidence,
  RecoveryPlanner,
  type RecoveryPlannerOptions,
  classifyGateFailure,
} from "./recovery.ts";
import type { MissionStatus, OrchestrationTask, TaskKind, TaskStatus, ZeroToolWait } from "./types.ts";

/**
 * Lane repo key for a task: its repo_id when bound, else the mission repo.
 * Shared with the coordinator so both sides address the same lane set.
 */
export function laneRepoKey(task: { repo_id?: string }, missionRepository: string): string {
  return task.repo_id ?? missionRepository;
}

/** Real clock/sleep for production; tests inject deterministic fakes. */
const realNow = (): number => Date.now();
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** How long a cached lane claim view is trusted before a git re-read. */
const LANE_VIEW_TTL = 1_000;
/**
 * Consecutive "gateway up, model not listed" probes before one real attempt is
 * let through the probe gate (issue #76).
 */
export const UNLISTED_PROBES_BEFORE_VERIFY = 3;

/** Status reason when an unlisted model gets one real attempt to confirm. */
function unlistedVerifyReason(result: ProbeResult): string {
  const model = result.model_id ? `model ${result.model_id}` : "the model";
  return `${model} is not listed by the gateway; trying it once to confirm`;
}

type AbortableResult<T> = { aborted: true } | { aborted: false; value: T };

/**
 * Map a worker failure marker (`transient:<category>`) to the resilience
 * infrastructure category. Returns null for markers that are NOT a confident
 * transient-infrastructure failure (so those keep the existing failure path).
 */
function infraCategoryFromWorkerMarker(marker?: string): InfraErrorCategory | null {
  if (!marker || !marker.startsWith("transient:")) return null;
  const sub = marker.slice("transient:".length);
  switch (sub) {
    case "rate_limit":
      return "RATE_LIMITED";
    case "compaction":
      return "CONTEXT_RECOVERABLE";
    // The worker already compacted once and the prompt still overflowed: the
    // task needs splitting (recovery), not an infrastructure retry window.
    case "context_overflow":
      return null;
    // An unknown model already had its one catalog-resync retry in the worker;
    // the gateway is healthy, so the infra window would only hide a
    // configuration error behind hours of waiting and a paused mission.
    // A bare 5xx ("server_error": no envelope, reason or refusal code) that
    // outlasted the worker's short retries is not evidence of an outage that
    // clears either: a deterministic upstream failure looks exactly like it.
    case "permanent":
    case "model_unavailable":
    case "server_error":
      return null;
    default:
      // server_unavailable, network, timeout
      return "TRANSIENT_INFRASTRUCTURE";
  }
}

/** Times one task run may be resumed after its worker went silent (hung). */
const MAX_INACTIVITY_RESUMES = 3;

export interface SchedulerLimits {
  maxActive: number;
  maxAgents: number;
  maxSubprocesses: number;
  maxPerRole: number;
}

export const DEFAULT_LIMITS: SchedulerLimits = {
  maxActive: 6,
  maxAgents: 3,
  maxSubprocesses: 3,
  maxPerRole: 2,
};

/**
 * Resolve the scheduler's concurrency limits from the environment.
 *
 * The defaults cap a single host so a handful of missions cannot saturate
 * the gateway, but an operator running dozens of missions against the same
 * project must be able to raise the caps per host without a code change.
 * Invalid values (non-numeric, zero, negative) fall back to the default for
 * that key only — one bad env var must not zero out or break a limit.
 */
export function resolveSchedulerLimits(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
  capacity?: number,
): SchedulerLimits {
  const limits: SchedulerLimits = { ...DEFAULT_LIMITS };
  // The gateway's advertised per-model concurrency replaces the fixed
  // per-role default; an env override below still wins.
  if (capacity !== undefined && Number.isFinite(capacity) && capacity >= 0) limits.maxPerRole = Math.floor(capacity);
  const num = (key: string): number | undefined => {
    const v = env[key];
    if (!v) return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  };
  const maxActive = num("PI_ENGINEERING_MAX_ACTIVE");
  const maxAgents = num("PI_ENGINEERING_MAX_AGENTS");
  const maxSubprocesses = num("PI_ENGINEERING_MAX_SUBPROCESSES");
  const maxPerRole = num("PI_ENGINEERING_MAX_PER_ROLE");
  if (maxActive != null) limits.maxActive = maxActive;
  if (maxAgents != null) limits.maxAgents = maxAgents;
  if (maxSubprocesses != null) limits.maxSubprocesses = maxSubprocesses;
  if (maxPerRole != null) limits.maxPerRole = maxPerRole;
  return limits;
}

export interface ScheduledTaskResult {
  taskId: string;
  status: TaskStatus;
  attempt: number;
}

export interface SchedulerOptions {
  store: MissionStore;
  broker: ExecutionBroker;
  limits?: Partial<SchedulerLimits>;
  /**
   * Concurrency the gateway catalogue advertises (per-model `active_limit` /
   * slots), read on every capacity check. Replaces the default per-role cap;
   * explicit limits and env overrides still win.
   */
  gatewayCapacity?: (identity?: GatewayCapacityIdentity) => number | undefined;
  /** The model a task is routed to, to key its cap by that model's limit. */
  modelForTask?: (task: OrchestrationTask) => GatewayCapacityIdentity | undefined;
  /** Fallback wake interval of the pass loop (default 1000 ms); events wake it sooner. */
  passTickMs?: number;
  /** Called when a task reaches a terminal state. */
  onTaskSettled?: (missionId: string, taskId: string, status: TaskStatus) => void;
  /** Called whenever execution has no active worker because recovery is waiting or has stopped. */
  onStatus?: (notice: MissionSchedulerStatusNotice) => void;
  /**
   * Mission-level gateway resilience config. Defaults to the environment-resolved
   * config (90-min time-based window, 10s probes, auto-resume). A transient
   * infrastructure failure in a worker is retried within this window (parking
   * the mission in a WAITING_* state) instead of failing the task; on exhaustion
   * the mission pauses (PAUSED_INFRASTRUCTURE), not fails.
   */
  resilience?: GatewayResilienceConfig;
  /** Lightweight gateway recovery probe. Defaults to a pass-through healthy probe. */
  probe?: RecoveryProbe;
  /** Injectable clock (default Date.now) for the retry window + circuit breaker. */
  now?: () => number;
  /** Injectable sleep (default real setTimeout) for probe waits. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable RNG (default Math.random) for probe jitter. */
  rand?: () => number;
  /** Acquires renewable mission/repository fencing immediately before each dispatch. */
  acquireAuthority?: (task: OrchestrationTask, signal?: AbortSignal) => Promise<DispatchAuthority>;
  /** Mission-wide durable retry/repair ceiling. */
  recovery?: RecoveryPlannerOptions;
  /**
   * Cross-mission/host lane coordinator for repo write serialization. Defaults
   * to a cap-unlimited in-memory coordinator (per-process overlap only).
   */
  lanes?: LaneCoordinator;
  /** Stable identity of this scheduler for lane claims (host/mission owner). */
  ownerId?: string;
}

export interface MissionSchedulerStatusNotice {
  missionId: string;
  taskId: string;
  status: MissionStatus;
  action: "retrying" | "resumed" | "paused";
  reason: string;
  attempt: number;
  nextActionAt?: number;
  terminal: boolean;
}

/** Failure classifier (spec 02 retry/recovery). */
export function classifyFailure(
  err: unknown,
  task: OrchestrationTask,
): { action: "retry" | "repair" | "replan" | "block"; reason: string } {
  const msg = err instanceof Error ? err.message : String(err);
  const low = msg.toLowerCase();
  // A forged or drifted recovery replay is a deterministic integrity failure:
  // retrying the identical replay can only fail the identical way.
  if (/replacement replay fingerprint\/full-spec mismatch/.test(low)) {
    return { action: "block", reason: `recovery integrity: ${msg}` };
  }
  if (/(transient|timeout|429|rate.?limit|network|econnreset|temporary)/.test(low)) {
    return { action: "retry", reason: `transient: ${msg}` };
  }
  if (/(context overflow|too long|max tokens|token limit)/.test(low)) {
    return { action: "retry", reason: `context overflow: ${msg}` };
  }
  if (/(merge conflict|conflict|unmerged)/.test(low)) {
    return { action: "repair", reason: `integration conflict: ${msg}` };
  }
  if (/(test fail|assertion|expected.*actual|compile error|type error)/.test(low)) {
    return { action: "repair", reason: `validation failed: ${msg}` };
  }
  return { action: task.failure_policy === "block" ? "block" : "retry", reason: msg };
}

// normalizeDomain/domainsOverlap live in workset.ts (shared with the lane
// coordinator, which must not import the scheduler); re-exported here so
// existing scheduler consumers keep the same import path.
import { domainsOverlap, normalizeDomain } from "./workset.ts";

export { domainsOverlap, normalizeDomain };

export class MissionScheduler {
  private readonly store: MissionStore;
  private readonly broker: ExecutionBroker;
  private readonly limits: SchedulerLimits;
  private readonly onTaskSettled?: SchedulerOptions["onTaskSettled"];
  private readonly onStatus?: SchedulerOptions["onStatus"];
  /** Active executions by task id (for write-domain conflict detection). */
  private readonly activeTasks = new Map<string, OrchestrationTask>();
  /** Counters for concurrency limits. */
  private counters = { agents: 0, subprocesses: 0, byRole: new Map<string, number>() };
  private readonly wakers = new Set<() => void>();
  private wakePending = false;
  private readonly passTickMs: number;
  private readonly gatewayCapacity: SchedulerOptions["gatewayCapacity"];
  private readonly modelForTask: SchedulerOptions["modelForTask"];
  private readonly perRoleExplicit: boolean;
  private readonly agentsExplicit: boolean;
  /** Mission-level gateway resilience config (time-based window, probes). */
  private readonly resilience: GatewayResilienceConfig;
  /** Lightweight gateway recovery probe. */
  private readonly probe: RecoveryProbe;
  /**
   * True when a real recovery probe was injected (e.g. HttpRecoveryProbe from
   * PI_GATEWAY_HEALTH_URL). Only a real probe can pace relaunches promptly and
   * decide an auto-resume; the default pass-through probe always says healthy.
   */
  private readonly hasRealProbe: boolean;
  private readonly clockNow: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly rand: () => number;
  private readonly acquireAuthority?: SchedulerOptions["acquireAuthority"];
  private readonly failureClassifier = new FailureClassifier();
  private readonly recoveryPlanner: RecoveryPlanner;
  /** Per-task active retry window (created on the first infra failure). */
  private readonly windows = new Map<string, RetryWindowState>();
  /**
   * Per-task outage bookkeeping that SURVIVES a pause and resume (unlike the
   * retry window): when the outage began, and how many relaunches it has
   * cost. Cleared only when the task succeeds.
   */
  private readonly outageStartedAt = new Map<string, number>();
  private readonly relaunches = new Map<string, number>();
  /**
   * In-memory: resets on controller restart (which leads to CONTROLLER_DISCONNECTED
   * recovery, not a lost mission).
   * Relaunches per task after executions that failed on the provider before any
   * tool call ran. These are not task attempts and not outage relaunches.
   */
  private readonly zeroToolRetries = new Map<string, number>();
  /** Tasks past the zero-tool retry cap: relaunch only on an authoritative healthy probe. */
  private readonly zeroToolHeld = new Set<string>();
  /**
   * Missions whose dispatch authority this process lost mid-run (#95). A fenced
   * process must not finalize the mission it no longer holds: the task is left
   * resumable for the NEW holder, which leaves the mission parked in whatever
   * `WAITING_*` state the resilience window set, and finalizing from there threw
   * an illegal transition out of `finalizeMission`.
   */
  private readonly authorityLost = new Set<string>();
  /** Per-task circuit breaker (prevents a request storm during recovery). */
  private readonly breakers = new Map<string, CircuitBreaker>();
  /** Consecutive "model not listed" probe answers per task (see probeGate). */
  private readonly unlistedProbes = new Map<string, number>();
  /** The unlisted probe answer that let a task's next attempt through to verify the model. */
  private readonly verifyingUnlisted = new Map<string, ProbeResult>();
  /** In-flight runners, retained so mission cancellation can await cleanup. */
  private readonly activeRuns = new Map<string, Set<Promise<void>>>();
  private readonly lanes: LaneCoordinator;
  private readonly ownerId: string;
  /** Cached live lane claims per repo, refreshed at most once per LANE_VIEW_TTL. */
  private readonly laneView = new Map<string, LaneClaim[]>();
  private readonly lastLaneViewAt = new Map<string, number>();
  /** Live lane leases held by tasks, and their next renewal time. */
  private readonly laneLeases = new Map<string, { lease: LaneLease; nextRenewAt: number }>();
  private readonly laneRenewInFlight = new Set<string>();

  constructor(opts: SchedulerOptions) {
    this.store = opts.store;
    this.broker = opts.broker;
    // Environment-resolved limits are the default so a host running dozens
    // of missions can raise the caps (PI_ENGINEERING_MAX_*); explicit
    // opts.limits still win per key.
    this.limits = { ...resolveSchedulerLimits(), ...opts.limits };
    this.passTickMs = Math.max(1, opts.passTickMs ?? 1_000);
    this.gatewayCapacity = opts.gatewayCapacity ?? observedGatewayCapacity;
    this.modelForTask = opts.modelForTask;
    this.perRoleExplicit = opts.limits?.maxPerRole !== undefined || !!process.env.PI_ENGINEERING_MAX_PER_ROLE;
    this.agentsExplicit = opts.limits?.maxAgents !== undefined || !!process.env.PI_ENGINEERING_MAX_AGENTS;
    this.onTaskSettled = opts.onTaskSettled;
    this.onStatus = opts.onStatus;
    // Resolve the time-based resilience config (env-overridable). Resilience is
    // ON by default so missions survive gateway outages; a probe + clock + sleep
    // are injectable for deterministic fault-injection tests.
    this.resilience = opts.resilience ?? resolveGatewayResilienceConfig();
    this.probe = opts.probe ?? healthyProbe();
    // For a Pi worker the runtime injects its CatalogRecoveryProbe (or an
    // HttpRecoveryProbe for PI_GATEWAY_HEALTH_URL), so this is true in
    // production even when the catalog probe has no target to ask: that
    // answer is a non-authoritative "healthy" and passes straight through.
    this.hasRealProbe = opts.probe !== undefined;
    this.clockNow = opts.now ?? realNow;
    this.sleepFn = opts.sleep ?? realSleep;
    this.rand = opts.rand ?? Math.random;
    this.acquireAuthority = opts.acquireAuthority;
    this.lanes =
      opts.lanes ?? new InMemoryLaneCoordinator({ config: { backend: "memory", leaseMs: 300_000, maxRepoWriters: 0 } });
    this.ownerId = opts.ownerId ?? `lane-${Math.random().toString(36).slice(2, 10)}`;
    this.recoveryPlanner = new RecoveryPlanner({
      decisionTtlMs: this.resilience.max_outage_ms,
      ...opts.recovery,
    });
  }

  /**
   * Compute the set of tasks that are runnable RIGHT NOW given current state:
   * deps all SUCCEEDED, no active write-domain conflict, concurrency has room.
   */
  runnable(missionId: string): OrchestrationTask[] {
    const tasks = this.store.listTasks(missionId);
    const byId = new Map(tasks.map((t) => [t.task_id, t]));
    const active = [...this.activeTasks.values()];
    const missionRepository = this.store.getMission(missionId)?.repository ?? "";
    const out: OrchestrationTask[] = [];
    for (const t of tasks) {
      if (t.status !== "PENDING" && t.status !== "READY" && t.status !== "WAITING") continue;
      // A dispatched task stays READY until the broker marks it RUNNING. Under
      // load that window outlasts a pass tick, and a second dispatch would run
      // the same task concurrently (duplicate worker, illegal RETRYING->RETRYING).
      if (this.activeTasks.has(t.task_id)) continue;
      if (t.status === "WAITING") {
        // Approvals etc. handled by caller; treat as not runnable here.
        continue;
      }
      const depsDone = t.depends_on.every(
        (dependencyId) =>
          byId.get(dependencyId)?.status === "SUCCEEDED" || this.store.isTaskSatisfiedBySupersession(dependencyId),
      );
      if (!depsDone) continue;
      if (t.mutates_repo) {
        const conflict = active.some(
          (a) =>
            a.mutates_repo &&
            (t.repo_id === undefined || a.repo_id === undefined || t.repo_id === a.repo_id) &&
            domainsOverlap(a.write_domains, t.write_domains),
        );
        if (conflict) continue;
        if (this.laneViewBlocked(t, missionRepository)) continue;
      }
      if (!this.hasCapacity(t)) continue;
      out.push(t);
    }
    return out;
  }

  private hasCapacity(t: OrchestrationTask): boolean {
    const kind = t.kind;
    if (this.activeTasks.size >= this.limits.maxActive) return false;
    const modelTask = kind === "agent" || kind === "review" || kind === "research";
    const observed = modelTask ? this.gatewayCapacity?.(this.modelForTask?.(t)) : undefined;
    const capacity = observed !== undefined && Number.isFinite(observed) && observed >= 0 ? observed : undefined;
    const maxAgents =
      !this.agentsExplicit && capacity !== undefined
        ? Math.max(this.limits.maxAgents, capacity)
        : this.limits.maxAgents;
    const maxPerRole = !this.perRoleExplicit && capacity !== undefined ? capacity : this.limits.maxPerRole;
    if (kind === "agent" && this.counters.agents >= maxAgents) return false;
    if ((kind === "process" || kind === "validation") && this.counters.subprocesses >= this.limits.maxSubprocesses) {
      return false;
    }
    if ((this.counters.byRole.get(t.role) ?? 0) >= maxPerRole) return false;
    return true;
  }

  private acquire(t: OrchestrationTask): void {
    this.activeTasks.set(t.task_id, t);
    if (t.kind === "agent") this.counters.agents++;
    if (t.kind === "process" || t.kind === "validation") this.counters.subprocesses++;
    this.counters.byRole.set(t.role, (this.counters.byRole.get(t.role) ?? 0) + 1);
  }

  /**
   * Sleep until something the pass loop cares about happens (a task settled
   * or released its lane/slot) or the fallback tick elapses. A wake that
   * arrives while the loop is mid-pass is remembered, never lost.
   */
  private idleUntilWake(): Promise<void> {
    if (this.wakePending) {
      this.wakePending = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.passTickMs);
      this.wakers.add(done);
    });
  }

  private wake(): void {
    if (this.wakers.size === 0) {
      this.wakePending = true;
      return;
    }
    for (const w of [...this.wakers]) w();
  }

  private release(t: OrchestrationTask): void {
    this.activeTasks.delete(t.task_id);
    if (t.kind === "agent") this.counters.agents--;
    if (t.kind === "process" || t.kind === "validation") this.counters.subprocesses--;
    this.counters.byRole.set(t.role, Math.max(0, (this.counters.byRole.get(t.role) ?? 0) - 1));
  }

  /** Run a mission to a terminal state, executing runnable tasks as capacity allows. */
  async runMission(missionId: string, signal?: AbortSignal): Promise<void> {
    // Topological sanity check (throws on cycle).
    assertAcyclic(this.store.listTasks(missionId));
    this.authorityLost.delete(missionId);
    let done = false;
    let canceling: Promise<void> | null = null;
    const cancelActive = (): Promise<void> => {
      canceling ??= Promise.all(
        [...this.activeTasks.values()]
          .filter((task) => task.mission_id === missionId)
          .map((task) => this.broker.cancelByTask(task.task_id, { resumable: isPauseAbort(signal) })),
      ).then(() => undefined);
      return canceling;
    };
    const onAbort = (): void => {
      void cancelActive();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (!done && !signal?.aborted) {
        // #95: authority moved to another holder mid-run. Stop dispatching and
        // return — the new holder owns this mission now. Continuing would re-offer
        // the READY/RETRYING task this process can no longer settle, spinning
        // forever against its own fenced authority, and the orchestrator would
        // then finalize a mission it no longer holds.
        if (this.authorityLost.has(missionId)) return;
        const mission = this.store.getMission(missionId);
        if (!mission || mission.status === "CANCELED" || mission.status === "FAILED" || mission.status === "COMPLETE") {
          return;
        }
        await this.refreshLaneViews(missionId);
        await this.renewDueLanes();
        const runnable = this.runnable(missionId);
        const terminal = this.store
          .listTasks(missionId)
          .filter((t) => ["SUCCEEDED", "FAILED", "CANCELED", "SKIPPED"].includes(t.status)).length;
        const total = this.store.listTasks(missionId).length;

        if (runnable.length === 0) {
          // Nothing runnable now. If every task is terminal, we are done; else
          // something is BLOCKED/WAITING (handled by caller) or a conflict that
          // will clear when an active task settles.
          if (terminal === total || total === 0) done = true;
          else if (this.activeTasks.size === 0) {
            // No active task and nothing runnable but not all terminal → blocked.
            const blocked = this.store
              .listTasks(missionId)
              .filter((t) => !["SUCCEEDED", "FAILED", "CANCELED", "SKIPPED"].includes(t.status));
            if (blocked.length > 0) {
              // A mutating task waiting on a lane keeps the mission alive: the
              // conflict may clear as another mission/host renews or releases.
              // Only a genuine deadlock (no lane dependency) terminates.
              const missionRepository = this.store.getMission(missionId)?.repository ?? "";
              const laneWaiting = blocked.some((t) => t.mutates_repo && this.laneViewBlocked(t, missionRepository));
              if (!laneWaiting) {
                // Deadlock or all deps failed; leave for orchestrator.
                done = true;
              }
            }
          }
          // If active tasks exist, wait for them.
          // Finished: a short drain beat (as before), not the idle wait.
          await this.abortable(
            done ? new Promise<void>((resolve) => setTimeout(resolve, 10)) : this.idleUntilWake(),
            signal,
          );
          continue;
        }

        // Launch runnable tasks incrementally, re-checking write-domain conflict
        // against tasks acquired earlier in this same pass so overlapping domains
        // serialize even when they were both "runnable" at pass start.
        for (const task of runnable) {
          if (signal?.aborted) break;
          if (this.hasConflict(task)) continue;
          if (!this.hasCapacity(task)) continue;
          // Idempotent: a resumed (already-READY) task must not throw on
          // READY -> READY; only transition from PENDING/WAITING.
          if (this.store.getTask(task.task_id)?.status !== "READY") {
            this.store.transitionTask(task.task_id, "READY");
          }
          this.acquire(task);
          this.trackRun(task, signal);
        }
        await this.abortable(this.idleUntilWake(), signal);
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) await cancelActive();
      try {
        await Promise.all(this.activeRuns.get(missionId) ?? []);
      } finally {
        this.activeRuns.delete(missionId);
      }
    }
  }

  private trackRun(task: OrchestrationTask, signal?: AbortSignal): void {
    let runs = this.activeRuns.get(task.mission_id);
    if (!runs) {
      runs = new Set();
      this.activeRuns.set(task.mission_id, runs);
    }
    const run = this.runOne(task, signal);
    runs.add(run);
    // Mark the detached runner handled immediately; runMission still observes
    // the original promise through Promise.all before clearing this mission set.
    void run.catch(() => undefined);
  }

  /**
   * True when this process lost dispatch authority for the mission during the
   * run that just finished (#95).
   *
   * The caller — the orchestrator — must then report the loss and make NO mission
   * transitions. The task is deliberately left resumable for the new holder, so
   * the mission is still parked in a `WAITING_*` state, and post-execution
   * finalization from there is an illegal transition. Un-parking it here would
   * also be wrong: another owner holds it now.
   *
   * Set by a fencing/ownership assertion failure at a settlement point, or by an
   * authority invalidation callback. Cleared when a run for that mission starts.
   */
  authorityLostFor(missionId: string): boolean {
    return this.authorityLost.has(missionId);
  }
  /**
   * True when this task has already reached a terminal state, i.e. a concurrent
   * run already settled it.
   *
   * A watchdog or recovery path can dispatch a duplicate run of a task that is
   * still settling. If one run succeeds the task while another is processing a
   * stale failure outcome, the losing run must NOT attempt an illegal
   * SUCCEEDED -> FAILED / SUCCEEDED -> RETRYING transition (which threw and
   * escaped as an unhandled rejection, leaving the mission corrupt). Guard every
   * terminal transition on this so a stale, losing run becomes a no-op.
   *
   * Note we guard on TERMINAL states, not on RUNNING/RETRYING: broker.execute()
   * can throw before the task is ever moved to RUNNING (e.g. a checkpoint
   * recovery artifact verification mismatch in preliminaryRecoveryContext). In
   * that case the task is still READY and THIS run must still be allowed to
   * settle it FAILED — skipping on a non-executing status would strand it READY.
   */
  private taskAlreadyTerminal(taskId: string): boolean {
    const status = this.store.getTask(taskId)?.status;
    return !!status && ["SUCCEEDED", "FAILED", "CANCELED", "BLOCKED", "SKIPPED"].includes(status);
  }

  private hasConflict(t: OrchestrationTask): boolean {
    if (!t.mutates_repo) return false;
    return [...this.activeTasks.values()].some(
      (a) =>
        a.mutates_repo &&
        (t.repo_id === undefined || a.repo_id === undefined || t.repo_id === a.repo_id) &&
        domainsOverlap(a.write_domains, t.write_domains),
    );
  }

  /**
   * Refresh cached lane claims for every repo this mission mutates, at most
   * once per LANE_VIEW_TTL per repo. A transient read failure keeps the stale
   * view rather than blocking the pass (the durable acquire still enforces).
   */
  private async refreshLaneViews(missionId: string): Promise<void> {
    const mission = this.store.getMission(missionId);
    if (!mission) return;
    const repoKeys = new Set<string>();
    for (const task of this.store.listTasks(missionId)) {
      if (!task.mutates_repo || task.repo_id === undefined) continue;
      repoKeys.add(laneRepoKey(task, mission.repository));
    }
    const now = this.clockNow();
    for (const repoKey of repoKeys) {
      const last = this.lastLaneViewAt.get(repoKey) ?? Number.NEGATIVE_INFINITY;
      if (now - last < LANE_VIEW_TTL) continue;
      try {
        this.laneView.set(repoKey, await this.lanes.listClaims(repoKey));
        this.lastLaneViewAt.set(repoKey, now);
      } catch {
        // Keep the stale view; the durable acquire enforces correctness.
      }
    }
  }

  /** Renew due lane leases (piggybacks the mission pass loop). */
  private async renewDueLanes(): Promise<void> {
    const now = this.clockNow();
    for (const [taskId, entry] of [...this.laneLeases]) {
      if (entry.nextRenewAt > now || this.laneRenewInFlight.has(taskId)) continue;
      this.laneRenewInFlight.add(taskId);
      try {
        const next = await this.lanes.renew(entry.lease);
        if (next === null) {
          // Claim lost (taken over): stop renewing; the owner is gone.
          this.laneLeases.delete(taskId);
        } else {
          this.laneLeases.set(taskId, { lease: next, nextRenewAt: now + this.lanes.leaseMs / 2 });
        }
      } catch {
        // Renewal failure: keep the existing entry and retry next pass.
      } finally {
        this.laneRenewInFlight.delete(taskId);
      }
    }
  }

  /**
   * Cheap pre-check against the cached lane view. Not authoritative — the
   * durable acquire in runOne is. Own claims (redispatch) never block.
   */
  private laneViewBlocked(task: OrchestrationTask, missionRepository: string): boolean {
    if (!task.mutates_repo) return false;
    const repoKey = laneRepoKey(task, missionRepository);
    const claims = this.laneView.get(repoKey) ?? [];
    const domains = laneDomainsOf(task);
    const integration = domains.length === 1 && domains[0] === INTEGRATION_DOMAIN;
    for (const claim of claims) {
      if (claim.taskId === task.task_id) continue;
      if (domains.some((d) => laneDomainOverlap(d, claim.domain))) return true;
    }
    if (!integration && this.lanes.maxRepoWriters > 0) {
      const writers = new Set(
        claims.filter((claim) => claim.domain !== INTEGRATION_DOMAIN).map((claim) => claim.taskId),
      );
      if (writers.size >= this.lanes.maxRepoWriters) return true;
    }
    return false;
  }

  /**
   * Acquire the repo lane for a mutating task. On contention or a corrupt
   * index the task is left READY to wait (never failed); only unexpected
   * errors propagate. Returns undefined when the task must wait.
   */
  private async tryAcquireLane(task: OrchestrationTask, repoId: string): Promise<LaneLease | undefined> {
    try {
      const lease = await this.lanes.acquire({
        repoId,
        domains: laneDomainsOf(task),
        ownerId: this.ownerId,
        missionId: task.mission_id,
        taskId: task.task_id,
      });
      this.laneLeases.set(task.task_id, { lease, nextRenewAt: this.clockNow() + this.lanes.leaseMs / 2 });
      this.store.recordLaneEvent("lane.acquired", task.mission_id, {
        repo_id: repoId,
        task_id: task.task_id,
        domains: lease.domains,
        fence: lease.fence,
      });
      return lease;
    } catch (error) {
      if (error instanceof LaneBlockedError) {
        this.store.recordLaneEvent("lane.wait", task.mission_id, {
          repo_id: repoId,
          task_id: task.task_id,
          blocking_claims: error.blockingClaims.map((claim) => ({
            taskId: claim.taskId,
            ownerId: claim.ownerId,
            domain: claim.domain,
          })),
        });
        return undefined;
      }
      if (error instanceof LaneIndexCorruptError) {
        this.store.recordLaneEvent("lane.index_corrupt", task.mission_id, {
          repo_id: repoId,
          task_id: task.task_id,
        });
        this.store.addFinding({
          mission_id: task.mission_id,
          task_id: task.task_id,
          severity: "blocking",
          category: "lanes",
          file: null,
          line: null,
          summary: error.message,
          evidence: null,
          recommended_action:
            "Resolve the corrupt lane index (refs/lanes/<repo>) before running more missions on this repo.",
        });
        return undefined;
      }
      throw error;
    }
  }

  /** Execute a single task with retry via the broker. */
  private async runOne(task: OrchestrationTask, signal?: AbortSignal): Promise<void> {
    let lease: LaneLease | undefined;
    try {
      if (task.mutates_repo) {
        const mission = this.store.getMission(task.mission_id);
        const repoId = laneRepoKey(task, mission?.repository ?? "");
        lease = await this.tryAcquireLane(task, repoId);
        if (lease === undefined) {
          // Lane blocked or index corrupt: leave the task READY to wait. The
          // pass loop re-dispatches it once the conflict clears; never fail a
          // task purely on lane contention.
          return;
        }
      }
      await this.executeWithRetry(task, signal);
    } finally {
      try {
        if (lease) {
          this.laneLeases.delete(task.task_id);
          this.store.recordLaneEvent("lane.released", task.mission_id, {
            task_id: task.task_id,
            repo_id: lease.repoId,
          });
          await this.lanes.release(lease).catch(() => undefined);
        }
        // Whatever path ended the task, a terminal task leaves the resilience
        // window (a paused task stays RETRYING and keeps its park).
        const status = this.store.getTask(task.task_id)?.status;
        if (status && ["SUCCEEDED", "FAILED", "BLOCKED", "CANCELED", "SKIPPED"].includes(status)) {
          this.leaveResilienceWindow(task);
        }
      } finally {
        // Always leave activeTasks: runnable() never re-offers an active task.
        this.release(task);
      }
      const settledStatus = this.store.getTask(task.task_id)?.status;
      this.onTaskSettled?.(task.mission_id, task.task_id, settledStatus ?? "FAILED");
      // A task parked READY (lane conflict or a repository_lease wait) is not
      // settled: waking the pass loop would re-offer it at once and spin. It is
      // re-offered on the fallback tick. Any other settlement wakes the loop, which
      // also covers the lane/slot this run just released.
      if (settledStatus !== "READY") this.wake();
    }
  }

  private async executeWithRetry(task: OrchestrationTask, signal?: AbortSignal): Promise<void> {
    let attempt = task.attempt;
    let inactivityResumes = 0;
    // A resumed run continues from the hung execution's preserved candidate.
    let resumeFromSha: string | undefined;
    while (true) {
      if (signal?.aborted) {
        this.stopTaskOnAbort(task, signal);
        return;
      }
      // Resilience probe gate: when a time-based retry window is active for this
      // task (a prior transient infrastructure failure), start a fresh worker
      // attempt ONLY once the recovery probe reports the gateway healthy; otherwise
      // wait the probe interval and re-check, without burning a full worker session.
      // On window exhaustion the mission is PAUSED (not FAILED).
      const gate = await this.probeGate(task, signal);
      this.wake();
      if (gate === "aborted") {
        this.stopTaskOnAbort(task, signal);
        return;
      }
      if (gate === "paused") return;
      if (gate === "wait") continue;
      // Only a run that really launches is an attempt: probe waits are not.
      attempt++;
      // Consume the unlisted answer that let this attempt through (if any) now,
      // so an attempt that never produces an outcome cannot leave it behind
      // for a later, ordinary transient to report.
      const verifying = this.verifyingUnlisted.get(task.task_id);
      this.verifyingUnlisted.delete(task.task_id);

      let authority: DispatchAuthority | undefined;
      try {
        authority = await this.acquireAuthority?.(this.store.getTask(task.task_id) ?? task, signal);
        if (authority) this.store.assignTaskAuthority(task.task_id, authority.missionIdentity);
      } catch (error) {
        if (signal?.aborted) {
          this.stopTaskOnAbort(task, signal);
          return;
        }
        // Another mission holds the repository past the wait ceiling: the task
        // stays READY with its durable named wait (no attempt consumed, not
        // BLOCKED) and the pass loop offers it again.
        if (error instanceof RepositoryLeasedError) return;
        this.store.transitionTask(task.task_id, "BLOCKED", "system", {
          failure_reason: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      let handle: ExecutionHandle | undefined;
      try {
        // execute() itself can throw (e.g. no backend registered for the kind).
        // Left outside the try it escaped the fire-and-forget run as an
        // unhandled rejection and left the task stuck in READY, which then threw
        // an illegal READY -> READY transition on the next pass.
        handle = await this.broker.execute({
          taskId: task.task_id,
          missionId: task.mission_id,
          repoId: task.repo_id,
          kind: brokerKind(task.kind),
          role: task.role,
          objective: task.objective,
          contextRef: task.context_ref,
          mutatesRepo: task.mutates_repo,
          writeDomains: task.write_domains,
          isolation: task.isolation,
          // Re-read per attempt: a quota handoff may have switched the task's model (and its resume point) since the
          // closure's snapshot was taken, and the retry must honour it.
          modelRequirements: (this.store.getTask(task.task_id) ?? task).execution_requirements,
          deliverables: task.deliverables,
          executionBudgetMs: task.execution_budget_ms,
          checkpointPolicy: task.checkpoint_policy,
          requiredOutputArtifacts: task.required_output_artifacts,
          candidateBaseSha: resumeFromSha ?? (this.store.getTask(task.task_id) ?? task).repair_base_candidate_sha,
          authority,
        });
        authority?.onInvalidated(() => {
          // A controller-disconnect invalidation must NOT terminally cancel the
          // in-flight task: leave it RETRYING so orphan-recovery re-runs the SAME
          // task instead of advancing the phase (e.g. dispatching the integrator
          // against an empty candidate).
          this.authorityLost.add(task.mission_id);
          void handle?.cancel({ resumable: true });
        });
        if (signal?.aborted) {
          await handle.cancel();
          return;
        }
        authority?.assertAuthoritative();
        this.store.transitionTask(task.task_id, "RUNNING", "system", {
          attempt,
          assigned_execution_id: handle.executionId,
        });
        const outcome = await handle.result();
        authority?.assertAuthoritative();
        // A task canceled underneath the runner (constraint steering) is already
        // CANCELED; CANCELED -> SUCCEEDED is an illegal transition and used to
        // escape as an unhandled rejection from the fire-and-forget run.
        if (this.store.getTask(task.task_id)?.status !== "RUNNING") return;
        // Resolution is not success: backends report failure through exitStatus
        // without throwing. Treating resolution as success let a failed worker
        // satisfy the completion gate.
        if (outcome.exitStatus !== "succeeded") {
          // A worker transient-infra marker (e.g. `transient:server_unavailable`)
          // enters the time-based resilience window (park in WAITING_*, retry,
          // pause on exhaustion) instead of immediately failing the task. Other
          // non-throwing failures keep the existing behaviour.
          const infraCat = infraCategoryFromWorkerMarker(outcome.error);
          if (infraCat && verifying) this.reportUnlistedModel(task, verifying, outcome);
          // An implementer execution that failed on the provider before any tool
          // ran left no side effects: it is not a task attempt, and the
          // outage relaunch/duration ceilings (which end in FAILED -> BLOCKED)
          // do not apply to it. It is bounded by the zero-tool retry cap
          // (which holds the mission in WAITING_FOR_LLM) and the retry window.
          const zeroTool = infraCat !== null && task.kind === "agent" && outcome.toolCalls === 0;
          const ceiling = infraCat && !zeroTool ? this.outageCeiling(task, outcome) : null;
          if (ceiling) {
            authority?.assertAuthoritative();
            if (this.taskAlreadyTerminal(task.task_id)) return;
            this.settleTaskRecoveries(task, "failed");
            this.recordTerminalFailure(task, ceiling, handle.executionId, outcome.error, outcome);
            this.store.transitionTask(task.task_id, "FAILED", "system", { failure_reason: ceiling });
            return;
          }
          if (infraCat) {
            const res = this.resilienceGate(task, infraCat);
            if (res.paused) return;
            if (res.retry) {
              let waitMs = res.waitMs;
              let waitReason: string | undefined;
              let zeroToolWait: ZeroToolWait | undefined;
              if (zeroTool) {
                const retries = (this.zeroToolRetries.get(task.task_id) ?? 0) + 1;
                this.zeroToolRetries.set(task.task_id, retries);
                const cap = this.resilience.max_zero_tool_retries ?? DEFAULT_GATEWAY_RESILIENCE.max_zero_tool_retries!;
                if (retries > cap) {
                  this.zeroToolHeld.add(task.task_id);
                  waitMs = Math.max(waitMs, this.resilience.max_backoff_ms ?? this.resilience.probe_interval_ms);
                  this.onStatus?.({
                    missionId: task.mission_id,
                    taskId: task.task_id,
                    status: "WAITING_FOR_LLM",
                    action: "retrying",
                    reason: `${retries - 1} executions failed on the provider before any tool call; waiting for a healthy gateway probe`,
                    attempt: task.attempt,
                    nextActionAt: this.clockNow() + waitMs,
                    terminal: false,
                  });
                }
                const failureClass = /connection error/i.test(outcome.summary ?? "")
                  ? "connection error"
                  : (outcome.error ?? "provider failure").replace(/^transient:/, "").replace(/_/g, " ");
                waitReason = `waiting for provider: ${Math.min(retries, cap)}/${cap} zero-tool-call retries (${failureClass}); next probe at ${new Date(this.clockNow() + waitMs).toISOString()}`;
                zeroToolWait = { retries: Math.min(retries, cap), cap, failureClass };
                // Not a task attempt: the next run reuses this attempt number.
                attempt--;
              }
              const recoveryStop = await this.authorizeRetry(
                task,
                {
                  missionId: task.mission_id,
                  taskId: task.task_id,
                  executionId: handle.executionId,
                  summary: outcome.summary ?? outcome.error ?? "provider transient failure",
                  evidenceRefs: outcome.artifactRefs,
                  category: "PROVIDER_TRANSIENT",
                  observedAt: new Date(this.clockNow()).toISOString(),
                },
                this.clockNow() + waitMs,
                waitReason,
                zeroToolWait,
              );
              if (recoveryStop) {
                authority?.assertAuthoritative();
                if (this.taskAlreadyTerminal(task.task_id)) return;
                this.settleTaskRecoveries(task, "failed");
                this.recordTerminalFailure(task, recoveryStop, handle.executionId, outcome.error, outcome);
                this.store.transitionTask(task.task_id, "FAILED", "system", { failure_reason: recoveryStop });
                return;
              }
              authority?.assertAuthoritative();
              if (this.taskAlreadyTerminal(task.task_id)) return;
              this.store.transitionTask(task.task_id, "RETRYING", "system", { attempt });
              const waited = await this.abortable(this.sleepFn(waitMs), signal);
              if (waited.aborted) {
                this.stopTaskOnAbort(task, signal);
                return;
              }
              continue;
            }
          }
          // A hung worker (no activity for the whole inactivity window) is
          // resumed, not failed: its checkpoint and branch are preserved and a
          // fresh execution picks the task up. Bounded so a worker that hangs
          // every time still surfaces as a failure.
          if (outcome.error === INACTIVITY_MARKER && inactivityResumes < MAX_INACTIVITY_RESUMES) {
            inactivityResumes++;
            const recoveryStop = await this.authorizeRetry(task, {
              missionId: task.mission_id,
              taskId: task.task_id,
              executionId: handle.executionId,
              summary: outcome.summary ?? "worker showed no activity for the inactivity window",
              // Each hung execution is distinct evidence, so the per-fingerprint
              // strategy budget does not cut the resume count short.
              evidenceRefs: [...outcome.artifactRefs, `execution:${handle.executionId}`],
              category: "ORPHANED_EXECUTION",
              observedAt: new Date(this.clockNow()).toISOString(),
            });
            if (!recoveryStop) {
              // The broker checkpointed the hung run's work (dirty edits
              // included) before releasing it; continue from that candidate
              // rather than from the mission base.
              const preserved = this.store
                .listTaskCheckpoints(task.mission_id, task.task_id)
                .filter((checkpoint) => checkpoint.executionId === handle?.executionId)
                .at(-1)?.candidateSha;
              if (preserved) resumeFromSha = preserved;
              authority?.assertAuthoritative();
              if (this.taskAlreadyTerminal(task.task_id)) return;
              this.store.transitionTask(task.task_id, "RETRYING", "system", { attempt });
              continue;
            }
          }
          // Surface the worker's own result summary (guard aborts, budget
          // exhaustion, timeouts, no-result) — exitStatus alone hid the cause.
          const detail = outcome.summary ? `: ${outcome.summary}` : "";
          authority?.assertAuthoritative();
          if (this.taskAlreadyTerminal(task.task_id)) return;
          this.settleTaskRecoveries(task, "failed");
          this.recordTerminalFailure(
            task,
            `backend reported ${outcome.exitStatus}${detail}`,
            handle.executionId,
            outcome.error,
            outcome,
          );
          this.store.transitionTask(task.task_id, "FAILED", "system", {
            failure_reason: `backend reported ${outcome.exitStatus}${detail}`,
          });
          return;
        }
        // Success: clear the resilience window, close the breaker, and resume the
        // mission out of any WAITING state it was parked in.
        this.breakerSuccess(task);
        this.clearResilience(task);
        this.forgetOutage(task);
        if (this.resumeToExecuting(task.mission_id)) {
          this.onStatus?.({
            missionId: task.mission_id,
            taskId: task.task_id,
            status: "EXECUTING",
            action: "resumed",
            reason: "infrastructure recovery succeeded",
            attempt,
            terminal: false,
          });
        }
        authority?.assertAuthoritative();
        this.store.transitionTask(task.task_id, "SUCCEEDED");
        this.settleTaskRecoveries(task, "succeeded");
        return;
      } catch (err) {
        if (authority) {
          try {
            authority.assertAuthoritative();
          } catch (authorityError) {
            // #95: this process no longer holds the mission. Cancel resumably so
            // the new holder re-runs the SAME task, reject the late execution, and
            // stop touching this mission: no task terminal transition, no un-park,
            // no finalization. The orchestrator reads `authorityLostFor` and
            // returns without making mission transitions of its own.
            this.authorityLost.add(task.mission_id);
            await handle?.cancel({ resumable: true }).catch(() => undefined);
            if (handle) {
              this.store.rejectLateExecution(
                handle.executionId,
                authorityError instanceof Error ? authorityError.message : String(authorityError),
              );
            }
            return;
          }
        }
        if (signal?.aborted) {
          this.stopTaskOnAbort(task, signal);
          return;
        }
        if (this.store.getTask(task.task_id)?.status === "CANCELED") return;
        // Thrown failures (e.g. no backend registered) keep the existing
        // attempt-count repair path; the time-based window applies to the
        // worker's non-throwing transient-infrastructure outcomes above.
        const { action, reason } = classifyFailure(err, task);
        if (action === "retry" && attempt < task.max_attempts) {
          const recoveryStop = await this.authorizeRetry(task, {
            missionId: task.mission_id,
            taskId: task.task_id,
            executionId: handle?.executionId ?? null,
            summary: reason,
            evidenceRefs: [],
            category: /^transient:/i.test(reason) ? "PROVIDER_TRANSIENT" : undefined,
            observedAt: new Date(this.clockNow()).toISOString(),
          });
          if (recoveryStop) {
            authority?.assertAuthoritative();
            if (this.taskAlreadyTerminal(task.task_id)) return;
            this.settleTaskRecoveries(task, "failed");
            this.recordTerminalFailure(
              task,
              recoveryStop,
              handle?.executionId ?? null,
              err instanceof Error ? err.message : String(err),
            );
            this.store.transitionTask(task.task_id, "FAILED", "system", { failure_reason: recoveryStop });
            return;
          }
          authority?.assertAuthoritative();
          if (this.taskAlreadyTerminal(task.task_id)) return;
          // broker.execute() can throw before the task reaches RUNNING; a READY
          // task is already resumable, and READY -> RETRYING is illegal. The
          // old unconditional transition threw out of this catch block, so the
          // pass loop re-dispatched the READY task with a fresh attempt counter
          // and the retry budget (max_attempts) never applied: a livelock.
          if (this.store.getTask(task.task_id)?.status !== "READY") {
            this.store.transitionTask(task.task_id, "RETRYING", "system", { attempt });
          }
          continue;
        }
        authority?.assertAuthoritative();
        if (this.taskAlreadyTerminal(task.task_id)) return;
        this.settleTaskRecoveries(task, "failed");
        this.recordTerminalFailure(
          task,
          reason,
          handle?.executionId ?? null,
          err instanceof Error ? err.message : String(err),
        );
        this.store.transitionTask(task.task_id, "FAILED", "system", { failure_reason: reason });
        return;
      } finally {
        const closeError = await authority?.close();
        if (authority && closeError) {
          const identity = authority.repositoryIdentity ?? authority.missionIdentity;
          await this.store.recordOwnershipReleaseFailure({
            missionId: identity.missionId,
            taskId: task.task_id,
            ...(authority.repositoryIdentity ? { repoId: authority.repositoryIdentity.repoId } : {}),
            generation: identity.generation,
            fencingToken: identity.fencingToken,
            ownerId: identity.ownerId,
            renewBy: identity.renewBy,
            error: closeError,
          });
        }
      }
    }
  }

  private async authorizeRetry(
    task: OrchestrationTask,
    evidence: FailureEvidence,
    nextActionAt?: number,
    waitReason?: string,
    zeroToolWait?: ZeroToolWait,
  ): Promise<string | null> {
    const classification = this.failureClassifier.classify(evidence);
    if (!this.store.getFailureClassification(classification.classificationId)) {
      this.store.classifyFailure(classification);
    }
    const decision = this.recoveryPlanner.decide({
      classification,
      history: this.store.listRecoveryDecisions(task.mission_id),
      now: this.clockNow(),
      ...(nextActionAt !== undefined ? { nextActionAt } : {}),
      ...(waitReason !== undefined ? { waitReason } : {}),
      ...(zeroToolWait !== undefined ? { zeroToolWait } : {}),
      resumptionGeneration: this.store.listMissionResumptions(task.mission_id).at(-1)?.generation ?? 0,
    });
    const persisted = this.store.getRecoveryDecision(decision.recoveryId) ?? this.store.planRecovery(decision);
    if (persisted.status === "planned") {
      this.store.transitionRecovery(persisted.recoveryId, decision.action === "STOP" ? "exhausted" : "started");
    }
    await this.store.flush();
    return decision.action === "STOP" ? decision.expectedMaterialChange : null;
  }

  private recordTerminalFailure(
    task: OrchestrationTask,
    summary: string,
    executionId: string | null,
    structuredError?: string,
    outcome?: ExecutionOutcome,
  ): void {
    const evidence = {
      missionId: task.mission_id,
      taskId: task.task_id,
      executionId,
      summary: [structuredError, summary].filter(Boolean).join(": "),
      evidenceRefs: [],
      observedAt: new Date(this.clockNow()).toISOString(),
    };
    const inferred = this.failureClassifier.classify(evidence);
    const structuredCategory =
      !!structuredError &&
      !/repository-scoped git provider|git provider/i.test(structuredError) &&
      [
        "PROVIDER_TRANSIENT",
        "PROVIDER_PERMANENT",
        "AUTHORIZATION_OR_CREDENTIAL",
        "PERSISTENCE_FAILURE",
        "WORKSPACE_SCOPE_MISMATCH",
      ].includes(inferred.category);
    // A gate category is only true when the gate ran and reported a verdict. A
    // reviewer or validator that died on a provider error, a malformed output,
    // a capacity hold, a cut stream or a model restart says nothing about the
    // candidate, so it keeps the category inferred from what actually happened.
    const classification = structuredCategory
      ? inferred
      : classifyGateFailure(this.failureClassifier, task.kind, evidence, outcome);
    if (this.store.getFailureClassification(classification.classificationId)) return;
    this.store.classifyFailure({
      ...classification,
      blockerEpisodeId: this.store.getMission(task.mission_id)?.blocked_episode_id,
    });
  }

  private settleTaskRecoveries(task: OrchestrationTask, status: "succeeded" | "failed"): void {
    const taskClassifications = new Set(
      this.store
        .listFailureClassifications(task.mission_id)
        .filter((classification) => classification.taskId === task.task_id)
        .map((classification) => classification.classificationId),
    );
    for (const decision of this.store.listRecoveryDecisions(task.mission_id)) {
      if (decision.status === "started" && taskClassifications.has(decision.classificationId)) {
        this.store.transitionRecovery(decision.recoveryId, status);
      }
    }
  }

  /**
   * Probe gate: active only when a resilience retry window exists for the task.
   * Waits for gateway recovery before starting a real worker attempt, and pauses
   * the mission (not fails) when the retry window is exhausted.
   *   "proceed" — start a real attempt now;
   *   "wait"    — sleep (already done) and re-loop without an attempt;
   *   "paused"  — window exhausted; the mission is paused, stop.
   */
  private async probeGate(
    task: OrchestrationTask,
    signal?: AbortSignal,
  ): Promise<"proceed" | "wait" | "paused" | "aborted"> {
    if (signal?.aborted) return "aborted";
    const window = this.windows.get(task.task_id);
    if (!window) return "proceed";
    const cfg = this.resilience;
    if (!windowOpen(window, this.clockNow())) return this.pauseMission(task) ? "paused" : "proceed";
    // Circuit breaker: while OPEN and the cooldown has not elapsed, only probe.
    const breaker = this.breakers.get(task.task_id);
    if (breaker && !breaker.allowRequest()) {
      const waitMs = cfg.probe_interval_ms;
      this.onStatus?.({
        missionId: task.mission_id,
        taskId: task.task_id,
        status: this.store.getMission(task.mission_id)?.status ?? "WAITING_FOR_LLM",
        action: "retrying",
        reason: "recovery circuit is cooling down before the next gateway probe",
        attempt: this.store.getTask(task.task_id)?.attempt ?? task.attempt,
        nextActionAt: this.clockNow() + waitMs,
        terminal: false,
      });
      const waited = await this.abortable(this.sleepFn(waitMs), signal);
      if (waited.aborted) return "aborted";
      return "wait";
    }
    breaker?.tryHalfOpen();
    const probed = await this.abortable(this.probe.probe(), signal);
    if (probed.aborted) return "aborted";
    const result = probed.value;
    // Past the zero-tool retry cap only an authoritative answer releases the task.
    if (result.healthy && !(result.authoritative === false && this.zeroToolHeld.has(task.task_id))) {
      this.unlistedProbes.delete(task.task_id);
      return "proceed";
    }
    // The gateway is up but does not list the model. That never clears if the
    // model was removed, and does not matter for a legacy alias that still
    // routes, so after a few in a row let one real attempt through: a removed
    // model then fails fast with model_not_found instead of pausing forever,
    // and an alias simply runs. Auto-resume still requires a listed model.
    if (result.model_unlisted) {
      const unlisted = (this.unlistedProbes.get(task.task_id) ?? 0) + 1;
      if (unlisted >= UNLISTED_PROBES_BEFORE_VERIFY) {
        this.unlistedProbes.delete(task.task_id);
        this.verifyingUnlisted.set(task.task_id, result);
        this.onStatus?.({
          missionId: task.mission_id,
          taskId: task.task_id,
          status: this.store.getMission(task.mission_id)?.status ?? "WAITING_FOR_LLM",
          action: "retrying",
          reason: unlistedVerifyReason(result),
          attempt: this.store.getTask(task.task_id)?.attempt ?? task.attempt,
          nextActionAt: this.clockNow(),
          terminal: false,
        });
        return "proceed";
      }
      this.unlistedProbes.set(task.task_id, unlisted);
    } else {
      this.unlistedProbes.delete(task.task_id);
    }
    // Gateway still down: honour the reported wait (else the probe interval),
    // then re-probe without a real attempt.
    const waitMs = result.retry_after_ms ?? cfg.probe_interval_ms;
    this.onStatus?.({
      missionId: task.mission_id,
      taskId: task.task_id,
      status: this.store.getMission(task.mission_id)?.status ?? "WAITING_FOR_LLM",
      action: "retrying",
      reason: result.reason ?? result.scheduler_state ?? "gateway recovery probe is still unhealthy",
      attempt: this.store.getTask(task.task_id)?.attempt ?? task.attempt,
      nextActionAt: this.clockNow() + waitMs,
      terminal: false,
    });
    const waited = await this.abortable(this.sleepFn(waitMs), signal);
    if (waited.aborted) return "aborted";
    return "wait";
  }

  /** An aborted run: an operator pause leaves the task resumable, anything else cancels it. */
  private stopTaskOnAbort(task: OrchestrationTask, signal: AbortSignal | undefined): void {
    if (!isPauseAbort(signal)) {
      this.cancelTask(task);
      return;
    }
    if (this.store.getTask(task.task_id)?.status === "RUNNING") {
      this.store.transitionTask(task.task_id, "RETRYING", "system", {
        failure_reason: "interrupted by the operator; resumable",
      });
    }
  }

  private cancelTask(task: OrchestrationTask): void {
    this.unlistedProbes.delete(task.task_id);
    this.verifyingUnlisted.delete(task.task_id);
    const status = this.store.getTask(task.task_id)?.status;
    if (!status || ["SUCCEEDED", "FAILED", "CANCELED", "SKIPPED"].includes(status)) return;
    this.store.transitionTask(task.task_id, "CANCELED");
  }

  private async abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<AbortableResult<T>> {
    if (!signal) return { aborted: false, value: await operation };
    if (signal.aborted) return { aborted: true };
    return new Promise<AbortableResult<T>>((resolve, reject) => {
      const onAbort = (): void => resolve({ aborted: true });
      signal.addEventListener("abort", onAbort, { once: true });
      operation.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve({ aborted: false, value });
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  /**
   * Decide the resilience action for a transient-infrastructure failure. Within
   * the retry window, parks the mission in the matching WAITING_* state and
   * schedules a retry; on exhaustion pauses the mission (NOT FAILED) and leaves
   * the task resumable. Returns retry=false when resilience should not apply
   * (disabled) so the caller falls through to normal failure handling.
   */
  private resilienceGate(
    task: OrchestrationTask,
    cat: InfraErrorCategory,
  ): { retry: boolean; waitMs: number; paused: boolean } {
    const cfg = this.resilience;
    if (!cfg || !cfg.retry_transient_errors) return { retry: false, waitMs: 0, paused: false };
    let window = this.windows.get(task.task_id);
    if (!window) {
      window = startRetryWindow(this.clockNow(), cfg.retry_window_ms);
      this.windows.set(task.task_id, window);
    }
    if (!windowOpen(window, this.clockNow())) {
      if (this.pauseMission(task)) return { retry: false, waitMs: 0, paused: true };
      return { retry: false, waitMs: 0, paused: false };
    }
    // Park the mission in the state matching the failure category and record the
    // probe; the task is left resumable by the caller (RETRYING).
    this.parkMission(task.mission_id, CATEGORY_TO_STATE[cat] as MissionStatus);
    this.breakerFailure(task);
    const failures = window.probe_count;
    this.windows.set(task.task_id, recordProbe(window, this.clockNow()));
    // With a real recovery probe, relaunch pacing is the probe's job (probeGate
    // re-checks every probe interval and starts the next attempt as soon as the
    // gateway answers). Without one, each relaunch IS the probe: back off
    // exponentially from the probe interval to max_backoff_ms, so an outage of
    // hours costs dozens of worker sessions, not thousands.
    // Relaunches back off exponentially from the probe interval to
    // max_backoff_ms either way; a real probe additionally keeps a relaunch
    // from happening at all while it reports the gateway unhealthy (probeGate).
    const base = cfg.probe_interval_ms;
    const paced = Math.min(cfg.max_backoff_ms ?? base, base * 2 ** Math.min(failures, 30));
    const wait = paced + (cfg.jitter_ms > 0 ? Math.round(cfg.jitter_ms * this.rand()) : 0);
    this.onStatus?.({
      missionId: task.mission_id,
      taskId: task.task_id,
      status: CATEGORY_TO_STATE[cat] as MissionStatus,
      action: "retrying",
      reason: cat,
      attempt: task.attempt + 1,
      nextActionAt: this.clockNow() + wait,
      terminal: false,
    });
    return { retry: true, waitMs: wait, paused: false };
  }

  /** Park the mission in a state; idempotent and safe against illegal transitions. */
  private parkMission(missionId: string, state: MissionStatus): void {
    const mission = this.store.getMission(missionId);
    if (!mission || mission.status === state) return;
    try {
      this.store.transitionMission(missionId, state);
    } catch {
      /* mission already in an incompatible state — leave it */
    }
  }

  /** Move a parked mission back to EXECUTING once a task leaves the resilience
   * window (success or terminal failure). Only when no other task in the
   * mission is still paused (RETRYING), so a mission with a paused task never
   * reports EXECUTING. */
  private resumeToExecuting(missionId: string): boolean {
    const mission = this.store.getMission(missionId);
    if (!mission || mission.status === "EXECUTING") return false;
    const parked: MissionStatus[] = [
      "WAITING_FOR_LLM",
      "WAITING_FOR_CAPACITY",
      "WAITING_FOR_GATEWAY",
      "WAITING_FOR_MODEL",
      "WAITING_FOR_TOOL",
      "RECOVERING_CONTEXT",
      "RECOVERING_PROCESS",
      "PAUSED_INFRASTRUCTURE",
    ];
    if (!parked.includes(mission.status)) return false;
    const anyPaused = this.store.listTasks(missionId).some((t) => t.status === "RETRYING");
    if (anyPaused) return false;
    try {
      this.store.transitionMission(missionId, "EXECUTING");
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A task ended terminally (any terminal status). Drop its resilience bookkeeping
   * and un-park the mission from any WAITING_* or RECOVERING_* state the window
   * put it in, so the orchestrator's normal failure handling runs instead of
   * hitting an illegal transition out of the parked state.
   */
  private leaveResilienceWindow(task: OrchestrationTask): void {
    this.clearResilience(task);
    this.forgetOutage(task);
    this.resumeToExecuting(task.mission_id);
  }

  /** Pause a mission on retry-window exhaustion: PAUSED (not FAILED), resumable. */
  private pauseMission(task: OrchestrationTask): boolean {
    const mission = this.store.getMission(task.mission_id);
    if (!mission) return false;
    this.parkMission(task.mission_id, "PAUSED_INFRASTRUCTURE");
    this.markTaskResumable(task);
    this.clearResilience(task);
    this.onStatus?.({
      missionId: task.mission_id,
      taskId: task.task_id,
      status: "PAUSED_INFRASTRUCTURE",
      action: "paused",
      reason: "infrastructure retry window exhausted",
      attempt: this.store.getTask(task.task_id)?.attempt ?? task.attempt,
      terminal: true,
    });
    return true;
  }

  /** Leave a task in a resumable non-terminal state (RETRYING) for later re-run. */
  private markTaskResumable(task: OrchestrationTask): void {
    const status = this.store.getTask(task.task_id)?.status;
    if (status === "RUNNING") {
      this.store.transitionTask(task.task_id, "RETRYING", "system", {
        failure_reason: "infrastructure retry window exhausted — paused (auto-resume on recovery)",
      });
    }
  }

  private breakerFailure(task: OrchestrationTask): void {
    let breaker = this.breakers.get(task.task_id);
    if (!breaker) {
      breaker = new CircuitBreaker({
        threshold: this.resilience.circuit_breaker_threshold,
        openCooldownMs: this.resilience.probe_interval_ms,
        now: this.clockNow,
      });
      this.breakers.set(task.task_id, breaker);
    }
    breaker.recordFailure();
  }

  private breakerSuccess(task: OrchestrationTask): void {
    this.breakers.get(task.task_id)?.recordSuccess();
    this.breakers.delete(task.task_id);
  }

  /** Drop the task's retry window, breaker and unlisted-probe count. */
  private clearResilience(task: OrchestrationTask): void {
    this.windows.delete(task.task_id);
    this.breakers.delete(task.task_id);
    this.unlistedProbes.delete(task.task_id);
    this.verifyingUnlisted.delete(task.task_id);
  }

  /**
   * The attempt let through to verify an unlisted model came back transient
   * (a removed model that answers 503 rather than 404). The model is not
   * coming back: report it so a routing-aware probe moves its target, and the
   * next attempt, to another model instead of relaunching the dead one until
   * max_relaunches.
   */
  private reportUnlistedModel(
    task: OrchestrationTask,
    verifying: ProbeResult,
    outcome: { error?: string; summary?: string; model?: { provider: string; id: string } },
  ): void {
    if (!verifying.model_id || !verifying.model_provider) return;
    // Only an attempt that really ran on the probed model says anything about
    // it: the probe targets the implementer's model, while the attempt may be
    // another role on another model (or report no model at all).
    if (outcome.model?.provider !== verifying.model_provider || outcome.model.id !== verifying.model_id) return;
    this.probe.reportModelUnavailable?.(
      { provider: verifying.model_provider, id: verifying.model_id },
      {
        missionId: task.mission_id,
        taskId: task.task_id,
        reason: `unlisted by the gateway and the verification attempt failed: ${outcome.summary ?? outcome.error ?? "transient"}`,
      },
    );
  }

  /**
   * Record one more infra failure for the task and decide whether its outage
   * has hit a ceiling: the total duration (across pause and resume) or the
   * relaunch count. Returns the failure reason when it has, else null.
   */
  private outageCeiling(task: OrchestrationTask, outcome: { error?: string; summary?: string }): string | null {
    const cfg = this.resilience;
    const now = this.clockNow();
    const started = this.outageStartedAt.get(task.task_id) ?? now;
    this.outageStartedAt.set(task.task_id, started);
    const relaunches = (this.relaunches.get(task.task_id) ?? 0) + 1;
    this.relaunches.set(task.task_id, relaunches);
    const last = `last: ${outcome.error ?? "transient"}${outcome.summary ? ` — ${outcome.summary}` : ""}`;
    const maxOutage = cfg.max_outage_ms ?? Number.POSITIVE_INFINITY;
    if (now - started >= maxOutage) {
      return `transient infrastructure outage lasted ${formatWaitingFor(now - started)} (limit ${formatWaitingFor(maxOutage)}); ${last}`;
    }
    const maxRelaunches = cfg.max_relaunches ?? Number.POSITIVE_INFINITY;
    if (relaunches > maxRelaunches) {
      return `task relaunched ${maxRelaunches} times through a transient outage without success; ${last}`;
    }
    return null;
  }

  private forgetOutage(task: OrchestrationTask): void {
    this.outageStartedAt.delete(task.task_id);
    this.relaunches.delete(task.task_id);
    this.zeroToolRetries.delete(task.task_id);
    this.zeroToolHeld.delete(task.task_id);
  }

  /**
   * Pace a gate re-run after a provider failure. The recovery planner's
   * nextActionAt is "now", so the pacing comes from the scheduler's retry
   * window: exponential from probe_interval_ms up to max_backoff_ms.
   */
  async gateBackoff(attempt: number, signal?: AbortSignal): Promise<void> {
    const cfg = this.resilience;
    const wait = Math.min(
      cfg.max_backoff_ms ?? cfg.probe_interval_ms,
      cfg.probe_interval_ms * 2 ** Math.min(attempt, 30),
    );
    await this.abortable(this.sleepFn(wait), signal);
  }

  /** The resolved mission resilience config. */
  get resilienceConfig(): GatewayResilienceConfig {
    return this.resilience;
  }

  /** The scheduler's clock (injectable), for callers pacing against it. */
  now(): number {
    return this.clockNow();
  }

  /**
   * After a pause: watch the recovery probe until it reports healthy (true) or
   * `deadlineMs` (scheduler clock) passes (false). Probes back off from the
   * probe interval to max_backoff_ms, honouring a probe's retry_after_ms.
   * Returns false immediately when auto-resume is off, has no horizon, or no
   * real probe exists — the pass-through probe cannot tell a recovery apart.
   */
  async awaitRecovery(deadlineMs: number, signal?: AbortSignal, missionId?: string): Promise<boolean> {
    const cfg = this.resilience;
    if (!cfg.auto_resume_on_recovery || !this.hasRealProbe) return false;
    // Stop as soon as nobody needs the answer: the caller aborted, or the
    // mission left PAUSED_INFRASTRUCTURE (resumed or canceled elsewhere).
    const stillPaused = () =>
      missionId === undefined || this.store.getMission(missionId)?.status === "PAUSED_INFRASTRUCTURE";
    const recoveryTask = () =>
      missionId === undefined ? undefined : this.store.listTasks(missionId).find((task) => task.status === "RETRYING");
    let unlisted = 0;
    for (let n = 0; this.clockNow() < deadlineMs; n++) {
      if (signal?.aborted || !stillPaused()) return false;
      const probed = await this.abortable(this.probe.probe(), signal);
      if (probed.aborted) return false;
      const result = probed.value;
      // Only a real answer resumes: a probe that could not even resolve its
      // target (authoritative: false) says nothing about a recovery.
      if (result.healthy && result.authoritative !== false) return true;
      // Same rule as probeGate: a model the gateway keeps not listing never
      // "recovers", so after a few answers in a row resume anyway. The real
      // attempt then either runs (an alias), hands the task to another model,
      // or fails with model_not_found, instead of staying paused.
      unlisted = result.model_unlisted ? unlisted + 1 : 0;
      if (unlisted >= UNLISTED_PROBES_BEFORE_VERIFY) {
        if (missionId !== undefined) {
          const task = recoveryTask();
          if (task) this.verifyingUnlisted.set(task.task_id, result);
          this.onStatus?.({
            missionId,
            taskId: task?.task_id ?? "recovery",
            status: "PAUSED_INFRASTRUCTURE",
            action: "retrying",
            reason: unlistedVerifyReason(result),
            attempt: task?.attempt ?? n + 1,
            nextActionAt: this.clockNow(),
            terminal: false,
          });
        }
        return true;
      }
      const backoff = Math.min(
        cfg.max_backoff_ms ?? cfg.probe_interval_ms,
        cfg.probe_interval_ms * 2 ** Math.min(n, 30),
      );
      const jitter = cfg.jitter_ms > 0 ? Math.round(cfg.jitter_ms * this.rand()) : 0;
      const waitMs = Math.min(result.retry_after_ms ?? backoff + jitter, Math.max(0, deadlineMs - this.clockNow()));
      const task = recoveryTask();
      if (missionId !== undefined) {
        this.onStatus?.({
          missionId,
          taskId: task?.task_id ?? "recovery",
          status: "PAUSED_INFRASTRUCTURE",
          action: "retrying",
          reason: result.reason ?? result.scheduler_state ?? "gateway recovery probe is still unhealthy",
          attempt: task?.attempt ?? n + 1,
          nextActionAt: this.clockNow() + waitMs,
          terminal: false,
        });
      }
      const waited = await this.abortable(this.sleepFn(waitMs), signal);
      if (waited.aborted) return false;
      if (this.clockNow() >= deadlineMs || signal?.aborted) break;
    }
    if (missionId !== undefined && stillPaused() && !signal?.aborted && this.clockNow() >= deadlineMs) {
      const task = recoveryTask();
      this.onStatus?.({
        missionId,
        taskId: task?.task_id ?? "recovery",
        status: "PAUSED_INFRASTRUCTURE",
        action: "paused",
        reason: `auto-recovery horizon exhausted at ${new Date(deadlineMs).toISOString()}`,
        attempt: task?.attempt ?? 0,
        terminal: true,
      });
    }
    return false;
  }

  /** Lightweight gateway readiness check (for auto-resume decisions). */
  async gatewayHealthy(signal?: AbortSignal): Promise<boolean> {
    const result = await this.abortable(this.probe.probe(), signal);
    return !result.aborted && result.value.healthy;
  }

  /**
   * Re-run the paused task(s) of a mission whose infrastructure has recovered.
   * Transitions any RETRYING (resumable) tasks back to READY and drives the
   * scheduler to a new terminal state. Called on auto-resume (gateway healthy)
   * or on operator restart. Returns the final mission status.
   */
  async resumePausedMission(missionId: string, signal?: AbortSignal): Promise<MissionStatus> {
    const mission = this.store.getMission(missionId);
    if (!mission) throw new Error(`unknown mission ${missionId}`);
    // Only a paused mission is resumable here.
    if (mission.status !== "PAUSED_INFRASTRUCTURE") return mission.status;
    this.resumeToExecuting(missionId);
    // Re-queue any resumable (RETRYING) tasks.
    for (const t of this.store.listTasks(missionId)) {
      if (t.status === "RETRYING") {
        try {
          this.store.transitionTask(t.task_id, "READY");
        } catch {
          /* already re-queued */
        }
      }
    }
    await this.runMission(missionId, signal);
    return this.store.getMission(missionId)?.status ?? "FAILED";
  }
}

/** Map a domain task kind to a broker execution kind. */
export function brokerKind(kind: TaskKind): ExecutionRequestInput["kind"] {
  switch (kind) {
    case "agent":
    case "research":
      return kind;
    case "process":
      return "process";
    case "review":
      return "review";
    case "integration":
      return "integration";
    case "validation":
      return "validation";
    // Approval/aggregation are agent-shaped logical work.
    case "approval":
    case "aggregation":
      return "agent";
  }
}

/** Throw on a dependency cycle in a mission's task list. */
export function assertAcyclic(tasks: OrchestrationTask[]): void {
  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (t: OrchestrationTask): void => {
    if (visited.has(t.task_id)) return;
    if (visiting.has(t.task_id)) {
      throw new Error(`mission task dependency cycle detected at ${t.task_id}`);
    }
    visiting.add(t.task_id);
    for (const d of t.depends_on) {
      const dep = byId.get(d);
      if (dep) visit(dep);
    }
    visiting.delete(t.task_id);
    visited.add(t.task_id);
  };
  for (const t of tasks) visit(t);
}
