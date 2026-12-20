/**
 * Ledger-backed run execution (Missionless Execution Fabric, Phase 3).
 *
 * Implements the generic run seams (`RunExecutor`, `RunQueue`, `EvidencePolicy`
 * from `./runExecutor.ts`) against the Engineering Ledger: run lifecycle is
 * recorded as `agent.started` / `agent.heartbeat` / `agent.completed` /
 * `agent.failed` events (the same event vocabulary `EngineeringRuntime` uses),
 * dependency and write-conflict state is read from Ledger tasks, and completion
 * gating is a pure evidence policy. Nothing here knows about Missions: every
 * identifier is a work item, task, or run id.
 */

import type { Actor, WorkerRole } from "../core/types.ts";
import { beginGate } from "../intake/gate.ts";
import type { Ledger } from "../ledger/Ledger.ts";
import { scopesOverlap } from "../plan/taskDag.ts";
import type { WorkerExecutor, WorkerRequest } from "../workers/WorkerExecutor.ts";
import type { IdleConfig } from "./idleProposal.ts";
import type {
  EvidencePolicy,
  EvidencePolicyInput,
  EvidencePolicyVerdict,
  RunBackend,
  RunExecutor,
  RunHandle,
  RunOutcome,
  RunQueue,
  RunRequest,
  RunStatus,
} from "./runExecutor.ts";

// ------------------------------------------------------------------ backends

/** What any backend must report when its execution settles. */
export interface RunBackendResult {
  status: "completed" | "failed" | "canceled";
  summary?: string;
  /** Machine-readable failure marker, when the backend reports one. */
  error?: string;
  headCommit?: string;
  tree?: string;
  evidenceRefs?: string[];
  /** The model that produced the run, when known. */
  model?: string;
}

/** A pluggable execution backend (agent, process, review, ...). */
export interface RunBackendRunner {
  run(input: {
    request: RunRequest;
    /** The worktree this executor allocated for the run, when isolation was requested. */
    worktree: { path: string; branch: string } | null;
    /** Aborted on cancel and on timeout. */
    signal: AbortSignal;
  }): Promise<RunBackendResult>;
  /** Optional live-steering channel; absent means steering answers "no_channel". */
  onSteer?: (message: string) => void;
}

/** The payload shape the default `agent` backend understands. */
export interface AgentRunPayload {
  intake?: unknown;
  role?: WorkerRole;
  task: string;
  tools?: string[];
  cwd?: string;
  context?: string;
  deliverables?: string[];
}

function payloadOf(request: RunRequest): AgentRunPayload {
  const p = request.payload;
  if (typeof p === "object" && p !== null && typeof (p as AgentRunPayload).task === "string")
    return p as AgentRunPayload;
  if (typeof p === "string") return { task: p };
  return { task: JSON.stringify(p ?? "") };
}

/** The default `agent` backend: one fresh-context worker session per run. */
export function workerBackend(worker: WorkerExecutor): RunBackendRunner {
  return {
    async run(input): Promise<RunBackendResult> {
      const payload = payloadOf(input.request);
      const cwd = input.worktree?.path ?? payload.cwd;
      if (!cwd)
        return {
          status: "failed",
          error: "no-cwd",
          summary: "agent backend needs an allocated worktree or payload.cwd",
        };
      const req: WorkerRequest = {
        role: payload.role ?? "implementer",
        task: payload.task,
        tools: payload.tools ?? [],
        cwd,
        ...(payload.context ? { context: payload.context } : {}),
        ...(input.request.timeoutMs ? { timeoutMs: input.request.timeoutMs } : {}),
        runId: input.request.runId,
        workItemId: input.request.taskId,
        sessionId: input.request.runId,
        isolatedWorktree: input.worktree !== null,
        ...(input.worktree
          ? { assignedWorktree: { path: input.worktree.path, repositoryRoot: cwd, branch: input.worktree.branch } }
          : {}),
        signal: input.signal,
      };
      const run = await worker.run(req);
      const status = run.result.status === "completed" ? "completed" : "failed";
      const headCommit =
        typeof run.result.details?.head_commit === "string" ? (run.result.details.head_commit as string) : undefined;
      return {
        status,
        summary: run.result.summary,
        ...(run.result.error ? { error: run.result.error } : {}),
        ...(headCommit ? { headCommit } : {}),
        ...(run.result.evidence_refs.length > 0 ? { evidenceRefs: [...run.result.evidence_refs] } : {}),
        ...(run.usage?.model ? { model: run.usage.model } : {}),
      };
    },
  };
}

// ------------------------------------------------------------------ executor

export interface LedgerRunExecutorOptions {
  ledger: Ledger;
  /** Worker used by the default `agent` backend. */
  worker?: WorkerExecutor;
  /** Extra (or replacing) backends per kind. */
  backends?: Partial<Record<RunBackend, RunBackendRunner>>;
  /**
   * Allocates the isolated worktree for `isolation: "worktree"` runs. Without
   * one, mutating runs fail closed: they never fall back to the caller's checkout.
   */
  allocateWorktree?: (request: RunRequest) => Promise<{ path: string; branch: string } | null>;
}

interface ActiveRun {
  handle: LedgerRunHandle;
  runner: RunBackendRunner;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout> | undefined;
  timedOut: boolean;
  settled: boolean;
}

function toActor(authority: RunRequest["authority"], runId: string): Actor {
  const type = authority.actor.kind === "human" ? "user" : authority.actor.kind;
  return { type, run_id: runId };
}

class LedgerRunHandle implements RunHandle {
  readonly runId: string;
  readonly backend: RunBackend | undefined;
  worktree: string | null = null;
  status: RunStatus = "PENDING";
  readonly done: Promise<RunOutcome>;
  private resolveDone!: (outcome: RunOutcome) => void;
  private readonly cancelRun: () => Promise<void>;
  private readonly steerRun: (message: string) => "delivered" | "not_running" | "no_channel";

  constructor(
    runId: string,
    backend: RunBackend | undefined,
    hooks: {
      cancel: () => Promise<void>;
      steer: (message: string) => "delivered" | "not_running" | "no_channel";
    },
  ) {
    this.runId = runId;
    this.backend = backend;
    this.cancelRun = hooks.cancel;
    this.steerRun = hooks.steer;
    this.done = new Promise<RunOutcome>((resolve) => {
      this.resolveDone = resolve;
    });
  }

  /** @internal */
  settle(outcome: RunOutcome, status: RunStatus): void {
    this.status = status;
    this.resolveDone(outcome);
  }

  async cancel(): Promise<void> {
    await this.cancelRun();
  }

  steer(request: string): "delivered" | "not_running" | "no_channel" {
    return this.steerRun(request);
  }
}

/**
 * Dispatches runs, records their lifecycle in the Ledger, and tracks active
 * handles. Terminal runs leave the active set; the Ledger keeps the record.
 */
export class LedgerRunExecutor implements RunExecutor {
  private readonly ledger: Ledger;
  private readonly worker: WorkerExecutor | undefined;
  private readonly backends: Partial<Record<RunBackend, RunBackendRunner>>;
  private readonly allocateWorktree: LedgerRunExecutorOptions["allocateWorktree"];
  private readonly active = new Map<string, ActiveRun>();

  constructor(options: LedgerRunExecutorOptions) {
    this.ledger = options.ledger;
    this.worker = options.worker;
    this.backends = { ...(options.backends ?? {}) };
    this.allocateWorktree = options.allocateWorktree;
  }

  private resolveBackend(kind: RunBackend): RunBackendRunner | undefined {
    const override = this.backends[kind];
    if (override) return override;
    if (kind === "agent" && this.worker) return workerBackend(this.worker);
    return undefined;
  }

  async dispatch(request: RunRequest): Promise<RunHandle> {
    const runner = this.resolveBackend(request.backend);
    const workItemId =
      this.ledger.getWorkItem(request.taskId)?.id ?? this.ledger.getTask(request.taskId)?.work_item_id ?? null;
    const actor = toActor(request.authority, request.runId);
    const meta = {
      task_id: request.taskId,
      run_id: request.runId,
      authority_generation: request.authority.generation,
    };
    const payload = payloadOf(request);
    const role = payload.role ?? "implementer";

    const gate = request.isolation === "worktree" ? undefined : beginGate(payload.cwd, role, payload.intake);
    const intake = gate?.intake;
    const handle = new LedgerRunHandle(request.runId, request.backend, {
      cancel: () => this.cancel(request.runId),
      steer: (message) => this.steer(request.runId, message),
    });
    await this.ledger.emitEvent(
      "agent.started",
      workItemId,
      actor,
      { role, task: payload.task.slice(0, 200), ...(intake ? { intake } : {}) },
      { ...meta, idempotency_key: `${request.runId}:started` },
    );

    if (!runner) {
      await this.settleFailed(request, workItemId, actor, meta, `no backend registered for kind '${request.backend}'`);
      handle.settle(
        { runId: request.runId, status: "FAILED", error: `no backend registered for kind '${request.backend}'` },
        "FAILED",
      );
      return handle;
    }

    let worktree: { path: string; branch: string } | null = null;
    if (request.isolation === "worktree") {
      if (!this.allocateWorktree) {
        const error = "worktree isolation requested but no worktree allocator is configured";
        await this.settleFailed(request, workItemId, actor, meta, error);
        handle.settle({ runId: request.runId, status: "FAILED", error }, "FAILED");
        return handle;
      }
      try {
        worktree = await this.allocateWorktree(request);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await this.settleFailed(request, workItemId, actor, meta, `worktree allocation failed: ${message}`);
        handle.settle(
          { runId: request.runId, status: "FAILED", error: `worktree allocation failed: ${message}` },
          "FAILED",
        );
        return handle;
      }
      if (!worktree) {
        const error = "worktree allocation returned no worktree";
        await this.settleFailed(request, workItemId, actor, meta, error);
        handle.settle({ runId: request.runId, status: "FAILED", error }, "FAILED");
        return handle;
      }
      handle.worktree = worktree.path;
    }

    const controller = new AbortController();
    const entry: ActiveRun = {
      handle,
      runner,
      controller,
      timer: undefined,
      timedOut: false,
      settled: false,
    };
    this.active.set(request.runId, entry);
    handle.status = "RUNNING";
    if (request.signal) {
      if (request.signal.aborted) controller.abort();
      else request.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    if (request.timeoutMs && request.timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        entry.timedOut = true;
        controller.abort();
      }, request.timeoutMs);
    }

    void this.execute(entry, request, runner, worktree, workItemId, actor, meta, gate);
    return handle;
  }

  private async execute(
    entry: ActiveRun,
    request: RunRequest,
    runner: RunBackendRunner,
    worktree: { path: string; branch: string } | null,
    workItemId: string | null,
    actor: Actor,
    meta: { task_id: string; run_id: string; authority_generation: number },
    initialGate: ReturnType<typeof beginGate> | undefined,
  ): Promise<void> {
    const payload = payloadOf(request);
    const role = payload.role ?? "implementer";
    let outcome: RunOutcome;
    try {
      const cwd = worktree?.path ?? payload.cwd;
      const gate = initialGate ?? beginGate(cwd, role, payload.intake);
      if (!initialGate && gate.intake)
        await this.ledger.emitEvent(
          "agent.heartbeat",
          workItemId,
          actor,
          { role, intake: gate.intake },
          { ...meta, idempotency_key: `${request.runId}:intake` },
        );
      const result = await runner.run({ request, worktree, signal: entry.controller.signal });
      if (entry.timedOut) throw Error("backend timed out");
      if (result.status === "completed" && !entry.controller.signal.aborted) gate.finish();
      if (entry.controller.signal.aborted && !entry.timedOut) {
        outcome = { runId: request.runId, status: "CANCELED", error: "canceled" };
      } else if (result.status === "completed") {
        outcome = {
          runId: request.runId,
          status: "SUCCEEDED",
          ...(result.headCommit ? { headCommit: result.headCommit } : {}),
          ...(result.tree ? { tree: result.tree } : {}),
          ...(result.evidenceRefs ? { evidenceRefs: result.evidenceRefs } : {}),
        };
      } else if (result.status === "canceled") {
        outcome = { runId: request.runId, status: "CANCELED", error: result.error ?? "canceled" };
      } else {
        outcome = { runId: request.runId, status: "FAILED", error: result.error ?? result.summary ?? "backend failed" };
      }
      if (outcome.status === "SUCCEEDED") {
        await this.ledger.emitEvent(
          "agent.completed",
          workItemId,
          { ...actor, ...(result.model ? { model: result.model } : {}) },
          { role, status: "completed", ...(result.summary ? { summary: result.summary } : {}) },
          { ...meta, idempotency_key: `${request.runId}:ended` },
        );
      } else {
        await this.ledger.emitEvent(
          "agent.failed",
          workItemId,
          actor,
          {
            role,
            status: outcome.status === "CANCELED" ? "canceled" : "failed",
            error: outcome.error ?? "failed",
          },
          { ...meta, idempotency_key: `${request.runId}:ended` },
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (entry.timedOut) {
        outcome = { runId: request.runId, status: "FAILED", error: `timeout: ${message}` };
      } else if (entry.controller.signal.aborted) {
        outcome = { runId: request.runId, status: "CANCELED", error: "canceled" };
      } else {
        outcome = { runId: request.runId, status: "FAILED", error: message };
      }
      await this.ledger
        .emitEvent(
          "agent.failed",
          workItemId,
          actor,
          { role, status: outcome.status === "CANCELED" ? "canceled" : "failed", error: outcome.error ?? message },
          { ...meta, idempotency_key: `${request.runId}:ended` },
        )
        .catch(() => {});
    }
    this.cleanup(entry);
    entry.handle.settle(outcome, outcome.status);
    this.active.delete(request.runId);
  }

  /** Cancel a live run through its executor-side channel. */
  async cancel(runId: string): Promise<void> {
    const entry = this.active.get(runId);
    if (!entry || entry.settled) return;
    entry.controller.abort();
  }

  /** Steer a live run through its backend's channel, when it has one. */
  steer(runId: string, message: string): "delivered" | "not_running" | "no_channel" {
    const entry = this.active.get(runId);
    if (!entry || entry.handle.status !== "RUNNING") return "not_running";
    if (typeof entry.runner.onSteer !== "function") return "no_channel";
    entry.runner.onSteer(message);
    return "delivered";
  }

  getActive(runId: string): RunHandle | undefined {
    return this.active.get(runId)?.handle;
  }

  listActive(): readonly RunHandle[] {
    return [...this.active.values()].map((entry) => entry.handle);
  }

  private cleanup(entry: ActiveRun): void {
    entry.settled = true;
    if (entry.timer) clearTimeout(entry.timer);
  }

  private async settleFailed(
    request: RunRequest,
    workItemId: string | null,
    actor: Actor,
    meta: { task_id: string; run_id: string; authority_generation: number },
    error: string,
  ): Promise<void> {
    const payload = payloadOf(request);
    await this.ledger
      .emitEvent(
        "agent.failed",
        workItemId,
        actor,
        { role: payload.role ?? "implementer", status: "failed", error },
        { ...meta, idempotency_key: `${request.runId}:ended` },
      )
      .catch(() => {});
  }
}

// -------------------------------------------------------------------- queue

export interface LedgerRunQueueOptions {
  ledger: Ledger;
  /**
   * Write domains for a run. Defaults to the Ledger task's `scope_paths`;
   * override for runs whose domains are declared elsewhere.
   */
  domainsOf?: (request: RunRequest) => string[];
}

interface QueuedRun {
  runId: string;
  request: RunRequest;
  dependencies: string[];
}

/**
 * Dependency- and conflict-aware run queue backed by Ledger task state.
 *
 * A dependency is satisfied when it names a run completed through this queue,
 * a Ledger task marked `completed`, or a Ledger work item marked `COMPLETED`.
 * Write conflicts use the same path-overlap rule as the planner (`scopesOverlap`)
 * against the scopes of runs currently marked started.
 */
export class LedgerRunQueue implements RunQueue {
  private readonly ledger: Ledger;
  private readonly domainsOf: (request: RunRequest) => string[];
  private readonly waiting: QueuedRun[] = [];
  private readonly dispatched = new Map<string, QueuedRun>();
  private readonly started = new Map<string, string[]>();
  private readonly completed = new Set<string>();

  constructor(options: LedgerRunQueueOptions) {
    this.ledger = options.ledger;
    this.domainsOf =
      options.domainsOf ?? ((request: RunRequest) => this.ledger.getTask(request.taskId)?.scope_paths ?? []);
  }

  private idle?: AbortController;
  async idleCycle(repo: string, policy: IdleConfig) {
    if (this.idle || this.waiting.length || this.dispatched.size || this.started.size)
      return { status: "busy" as const };
    const idle = new AbortController();
    this.idle = idle;
    try {
      const { idleProposal } = await import("./idleProposal.ts");
      return await idleProposal(repo, policy, idle.signal);
    } finally {
      this.idle = undefined;
    }
  }
  enqueue(request: RunRequest, dependencies: string[]): number {
    this.idle?.abort();
    const entry: QueuedRun = { runId: request.runId, request, dependencies: [...dependencies] };
    this.waiting.push(entry);
    return this.waiting.length - 1;
  }

  dequeue(): RunRequest | undefined {
    for (let i = 0; i < this.waiting.length; i += 1) {
      const entry = this.waiting[i] as QueuedRun;
      if (!this.dependenciesSatisfied(entry)) continue;
      const domains = this.domainsOf(entry.request);
      if (this.conflictsWith(entry.runId, domains)) continue;
      this.waiting.splice(i, 1);
      this.dispatched.set(entry.runId, entry);
      return entry.request;
    }
    return undefined;
  }

  markStarted(runId: string): void {
    this.idle?.abort();
    const idx = this.waiting.findIndex((entry) => entry.runId === runId);
    const entry = idx >= 0 ? this.waiting.splice(idx, 1)[0] : this.dispatched.get(runId);
    if (!entry) return;
    this.dispatched.delete(runId);
    this.started.set(runId, this.domainsOf(entry.request));
  }

  markCompleted(runId: string): void {
    this.started.delete(runId);
    this.dispatched.delete(runId);
    const idx = this.waiting.findIndex((entry) => entry.runId === runId);
    if (idx >= 0) this.waiting.splice(idx, 1);
    this.completed.add(runId);
  }

  hasWriteConflict(runId: string, writeDomains: string[]): boolean {
    return this.conflictsWith(runId, writeDomains);
  }

  /** Runs currently holding write domains (started and not yet completed). */
  runningRunIds(): string[] {
    return [...this.started.keys()];
  }

  private conflictsWith(runId: string, domains: string[]): boolean {
    for (const [otherId, otherDomains] of this.started) {
      if (otherId === runId) continue;
      for (const a of domains) {
        for (const b of otherDomains) {
          if (scopesOverlap(a, b)) return true;
        }
      }
    }
    return false;
  }

  private dependenciesSatisfied(entry: QueuedRun): boolean {
    return entry.dependencies.every((dep) => this.isDone(dep));
  }

  private isDone(id: string): boolean {
    if (this.completed.has(id)) return true;
    if (this.ledger.getTask(id)?.status === "completed") return true;
    if (this.ledger.getWorkItem(id)?.status === "COMPLETED") return true;
    // A dependency may name another queued run: satisfied only once that run
    // itself completed through this queue.
    return false;
  }
}

// ----------------------------------------------------------- evidence policy

/**
 * Pure completion gate for Ledger-owned work: every required criterion needs
 * recorded evidence of the same type with status `pass`; `fail` and `skip`
 * never count. At `high`/`critical` risk, ANY failed evidence blocks
 * completion, even for criteria that were not marked required.
 */
export class LedgerEvidencePolicy implements EvidencePolicy {
  evaluate(input: EvidencePolicyInput): EvidencePolicyVerdict {
    const unmetCriteria: string[] = [];
    const blockers: string[] = [];
    for (const criterion of input.criteria) {
      if (!criterion.required) continue;
      const rows = input.evidence.filter((e) => e.type === criterion.id);
      const pass = rows.find((e) => e.status === "pass");
      if (pass) continue;
      unmetCriteria.push(criterion.id);
      const fail = rows.find((e) => e.status === "fail");
      if (fail) blockers.push(`criterion '${criterion.id}' failed: ${fail.summary}`);
      else if (rows.length > 0)
        blockers.push(
          `criterion '${criterion.id}' has no passing evidence (statuses: ${rows.map((e) => e.status).join(", ")})`,
        );
      else blockers.push(`criterion '${criterion.id}' has no evidence`);
    }
    if (input.risk === "high" || input.risk === "critical") {
      for (const row of input.evidence) {
        if (row.status === "fail") blockers.push(`failed evidence '${row.type}' blocks ${input.risk}-risk completion`);
      }
    }
    return { passed: unmetCriteria.length === 0 && blockers.length === 0, blockers, unmetCriteria };
  }
}
