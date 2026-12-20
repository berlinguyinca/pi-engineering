import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { withoutInjectedConfig } from "../git/gitEnvironment.ts";
import { safeGitOrThrow, safeGitSyncOut } from "../git/safeGit.ts";
import { Ledger } from "../ledger/Ledger.ts";
import { redactSecrets } from "../platform/redact.ts";
import { type ProcessIdentity, assessProcess, currentProcessIdentity } from "../runtime/isolation/processIdentity.ts";
import { LedgerRunExecutor, type RunBackendRunner } from "./ledgerRunExecutor.ts";
import type { RunHandle } from "./runExecutor.ts";

export interface BatchTask {
  id: string;
  owner: string;
  task: string;
  intake?: unknown;
}
const valid = (id: unknown) => typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id);
export function validateBatch(tasks: BatchTask[]) {
  if (
    !Array.isArray(tasks) ||
    !tasks.length ||
    tasks.length > 32 ||
    tasks.some(
      (t) =>
        !valid(t?.id) ||
        !valid(t?.owner) ||
        typeof t.task !== "string" ||
        !t.task.trim() ||
        redactSecrets(t.task) !== t.task ||
        redactSecrets(JSON.stringify(t.intake ?? null)) !== JSON.stringify(t.intake ?? null) ||
        t.task.trimStart().startsWith("-") ||
        t.task.includes("\0") ||
        Object.keys(t).some((k) => !["id", "owner", "task", "intake"].includes(k)) ||
        t.task.length > 16384,
    ) ||
    new Set(tasks.map((t) => t.id)).size !== tasks.length
  )
    throw Error("Expected 1–32 distinct tasks with IDs and owners");
}
function git(cwd: string, ...args: string[]) {
  return safeGitSyncOut(args, { cwd, trust: "strict" }).trim();
}
export function layout(repo: string, batch: string) {
  if (!valid(batch)) throw Error("Invalid batch ID");
  const cwd = realpathSync(repo);
  const common = resolve(cwd, git(cwd, "rev-parse", "--git-common-dir"));
  const dir = join(common, "pi-batches", batch);
  return { dir, file: join(dir, "ledger.jsonl"), cwd };
}
function location(dir: string, batch: string, id: string) {
  if (!valid(id)) throw Error("Invalid task ID");
  return { path: join(dir, "trees", id), branch: `batch/${batch}/${id}` };
}
export function processRunner(command: string, args: string[]): RunBackendRunner {
  if (!isAbsolute(command)) throw Error("Use an absolute executable path");
  return {
    async run({ request, worktree, signal }) {
      if (!worktree) throw Error("Worktree required");
      const task = (request.payload as BatchTask).task;
      const child = spawn(command, [...args, task], {
        cwd: worktree.path,
        env: withoutInjectedConfig(process.env),
        signal,
        stdio: "ignore",
      });
      const [code] = await once(child, "close");
      return code === 0 ? { status: "completed" } : { status: "failed", error: `Worker exited ${code}` };
    },
  };
}
interface Dispatch {
  proof?: unknown;
  repo: string;
  batch: string;
  tasks: BatchTask[];
  backend: RunBackendRunner;
  signal?: AbortSignal;
}
export async function dispatchBatch({ proof, repo, batch, tasks, backend, signal }: Dispatch): Promise<RunHandle[]> {
  const policy = proof === undefined ? undefined : (await import("./batchProof.ts")).proofPolicy(proof);
  validateBatch(tasks);
  tasks = structuredClone(tasks);
  signal?.throwIfAborted();
  const { dir, cwd, file } = layout(repo, batch);
  const head = git(cwd, "rev-parse", "HEAD");
  mkdirSync(resolve(dir, ".."), { recursive: true, mode: 0o700 });
  if (existsSync(dir)) throw Error("Batch exists. Observe it before starting a new batch.");
  mkdirSync(dir, { mode: 0o700 });
  const ledger = await Ledger.create(file);
  await ledger.emitEvent(
    "batch.dispatched",
    null,
    { type: "system" },
    {
      batch,
      head,
      proof: policy,
      coordinator: currentProcessIdentity(),
      tasks: tasks.map(({ id, owner, task }) => ({ id, owner, task: redactSecrets(task) })),
    },
  );
  const executor = new LedgerRunExecutor({
    ledger,
    backends: { agent: backend },
    allocateWorktree: async (request) => {
      const tree = location(dir, batch, request.taskId);
      await safeGitOrThrow(["worktree", "add", "-b", tree.branch, tree.path, head], { cwd, trust: "strict", signal });
      return tree;
    },
  });
  return Promise.all(
    tasks.map((t) =>
      executor.dispatch({
        taskId: t.id,
        runId: `${batch}:${t.id}`,
        payload: t,
        backend: "agent",
        isolation: "worktree",
        risk: "medium",
        signal,
        authority: { actor: { kind: "human", id: t.owner }, generation: 1 },
      }),
    ),
  );
}
export async function observeBatch(repo: string, batch: string) {
  const { dir, file } = layout(repo, batch);
  if (!existsSync(file)) throw Error("No batch ledger");
  const events = (await Ledger.create(file)).events();
  const plan = events.find((e) => e.type === "batch.dispatched" && e.payload.batch === batch);
  if (!plan || !Array.isArray(plan.payload.tasks)) throw Error("Missing batch plan");
  const tasks = plan.payload.tasks as BatchTask[];
  validateBatch(tasks);
  const coordinator = assessProcess(plan.payload.coordinator as ProcessIdentity).state;
  return tasks.map(({ id, owner }) => {
    const { path, branch } = location(dir, batch, id);
    const run = events.filter((e) => e.run_id === `${batch}:${id}`);
    const proofs = run.filter((e) => e.type === "verification.completed").map((e) => e.payload);
    const proof = proofs.at(-1);
    const last = run.filter((e) => e.type.startsWith("agent.")).at(-1);
    let tree = "missing";
    if (existsSync(path)) {
      try {
        tree =
          git(path, "branch", "--show-current") !== branch
            ? "reassigned"
            : git(path, "status", "--porcelain")
              ? "dirty"
              : "clean";
      } catch {
        tree = "unknown";
      }
    }
    const status =
      last?.type === "agent.failed"
        ? "blocked"
        : last?.type === "agent.completed"
          ? proof?.status === "escalated"
            ? "escalated"
            : proof?.status === "passed" && tree === "clean" && git(path, "rev-parse", "HEAD") === proof.head
              ? "done"
              : "awaiting-proof"
          : coordinator === "unknown"
            ? "unknown"
            : coordinator === "dead"
              ? "coordinator-lost"
              : last
                ? "running"
                : "queued";
    return {
      id,
      owner,
      status,
      proofs,
      dispatchedAt: plan.timestamp,
      worktree: path,
      branch,
      tree,
      reason: last?.payload.error,
    };
  });
}
