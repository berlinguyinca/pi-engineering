import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { Ledger, LedgerRevisionConflictError } from "../ledger/Ledger.ts";
type Role = "implement" | "plan" | "spec" | "review" | "judge";
type Pool = "pi" | "claude";
type Limits = Record<Pool, number>;
interface Job {
  taskId: string;
  role: Role;
  worktree: string;
}
interface Entry extends Job {
  status: "queued" | "running" | "blocked" | "awaiting-proof";
  losses: number;
  lease?: string;
  jobId?: string;
  heartbeat?: number;
  progressAt?: number;
  progressSequence?: number;
}
interface State {
  limits: Limits;
  jobs: Map<string, Entry>;
  identities: Set<string>;
}
interface Action {
  entry?: Entry;
  limits?: Limits;
  reason?: string;
}
const identifier = (id: string) => typeof id === "string" && /^[a-zA-Z0-9][\w:.-]{0,127}$/.test(id);
export function poolFor(role: Role): Pool {
  if (role === "implement") return "pi";
  if (["plan", "spec", "review", "judge"].includes(role)) return "claude";
  throw Error("Unknown job role");
}
function replay(ledger: Ledger) {
  const state: State = { limits: { pi: 0, claude: 0 }, jobs: new Map(), identities: new Set() };
  for (const event of ledger.events()) {
    if (event.type !== "pool.admission") throw Error("Use a dedicated pool ledger");
    const { entry, limits } = event.payload as Action;
    if (limits) state.limits = limits;
    if (entry) {
      const previous = state.jobs.get(entry.taskId);
      // Older logs only recorded heartbeats. Keep the first timestamp for this lease.
      state.jobs.set(
        entry.taskId,
        entry.status === "running" && entry.progressAt === undefined
          ? {
              ...entry,
              progressAt: previous?.lease === entry.lease ? (previous?.progressAt ?? entry.heartbeat) : entry.heartbeat,
            }
          : entry,
      );
      if (entry.jobId) state.identities.add(entry.jobId);
    }
  }
  return state;
}
// Only the trusted controller may mutate this dedicated ledger. Caller must
// authenticate identities and confirm process termination before reporting loss.
export class PoolAdmission {
  private readonly file: string;
  constructor(file: string) {
    this.file = resolve(file);
  }
  async list() {
    return Array.from(replay(await Ledger.create(this.file)).jobs.values());
  }
  async overdue(windowMs: number) {
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw Error("Invalid heartbeat window");
    const entries = await this.list();
    const before = Date.now() - windowMs;
    return entries.filter((e) => e.status === "running" && (e.heartbeat ?? 0) <= before);
  }
  async stalled(windowMs: number, now = Date.now()) {
    if (!Number.isSafeInteger(windowMs) || windowMs < 1 || !Number.isSafeInteger(now) || now < 0)
      throw Error("Invalid progress window");
    return (await this.list()).filter((e) => e.status === "running" && (e.progressAt ?? 0) <= now - windowMs);
  }
  progress(taskId: string, lease: string, sequence: number) {
    if (!Number.isSafeInteger(sequence) || sequence < 1) throw Error("Invalid progress sequence");
    return this.update("progress", taskId, ({ jobs }) => {
      const job = jobs.get(taskId);
      if (!job || job.status !== "running" || job.lease !== lease) return { reason: "stale" };
      if (sequence <= (job.progressSequence ?? 0)) return { reason: "old-progress" };
      const now = Date.now();
      return { entry: { ...job, heartbeat: now, progressAt: now, progressSequence: sequence } };
    });
  }
  private async update(action: string, taskId: string | undefined, decide: (state: State) => Action) {
    const ledger = await Ledger.create(this.file);
    for (let attempt = 0; attempt < 64; attempt++) {
      const revision = ledger.revision();
      const result = decide(replay(ledger));
      const accepted = !result.reason;
      try {
        await ledger.emitEvent(
          "pool.admission",
          null,
          { type: "system" },
          { action, accepted, ...result },
          { task_id: taskId },
          { expected_revision: revision },
        );
        return { accepted, reason: result.reason, entry: result.entry };
      } catch (error) {
        if (!(error instanceof LedgerRevisionConflictError)) throw error;
      }
    }
    throw Error("Pool contention. Retry against the current ledger.");
  }
  configure({ pi, claude }: Limits) {
    if (![pi, claude].every((n) => Number.isSafeInteger(n) && n >= 0)) throw Error("Invalid pool limit");
    return this.update("configure", undefined, () => ({ limits: { pi, claude } }));
  }
  register({ taskId, role, worktree }: Job) {
    poolFor(role);
    if (!identifier(taskId) || !isAbsolute(worktree) || resolve(worktree) !== worktree)
      throw Error("Invalid job binding");
    return this.update("register", taskId, ({ jobs }) => {
      if (jobs.has(taskId) || Array.from(jobs.values()).some((j) => j.worktree === worktree))
        return { reason: "duplicate-binding" };
      return { entry: { taskId, role, worktree, losses: 0, status: "queued" } };
    });
  }
  claim(taskId: string, pool: Pool, jobId: string) {
    if (!identifier(jobId) || !identifier(taskId)) throw Error("Invalid identity");
    return this.update("claim", taskId, ({ jobs, limits, identities }) => {
      const job = jobs.get(taskId);
      if (!job) return { reason: "unknown" };
      if (poolFor(job.role) !== pool) return { reason: "cross-role" };
      if (job.status === "running" && job.jobId === jobId) return { entry: job };
      if (job.status !== "queued") return { reason: "not-queued" };
      if (identities.has(jobId)) return { reason: "identity-reuse" };
      if (
        Array.from(jobs.values()).filter((j) => j.status === "running" && poolFor(j.role) === pool).length >=
        limits[pool]
      )
        return { reason: "capacity" };
      const now = Date.now();
      return {
        entry: {
          ...job,
          status: "running",
          lease: randomUUID(),
          jobId,
          heartbeat: now,
          progressAt: now,
          progressSequence: 0,
        },
      };
    });
  }
  heartbeat(taskId: string, lease: string) {
    return this.update("heartbeat", taskId, ({ jobs }) => {
      const job = jobs.get(taskId);
      if (!job || job.status !== "running" || job.lease !== lease) return { reason: "stale" };
      return { entry: { ...job, heartbeat: Date.now() } };
    });
  }
  finish(taskId: string, lease: string, outcome: "success" | "lost" | "failed") {
    if (!["success", "lost", "failed"].includes(outcome)) throw Error("Invalid outcome");
    return this.update(outcome, taskId, ({ jobs }) => {
      const job = jobs.get(taskId);
      if (!job || job.status !== "running" || job.lease !== lease) return { reason: "stale" };
      const losses = job.losses + (outcome === "lost" ? 1 : 0);
      return {
        entry: {
          taskId,
          role: job.role,
          worktree: job.worktree,
          losses,
          status: outcome === "success" ? "awaiting-proof" : outcome === "lost" && losses <= 3 ? "queued" : "blocked",
        },
      };
    });
  }
}
