/**
 * Retirement benchmark: measured live-model comparison for Phase 6 retirement
 * criterion 3 (docs/specs/pi-engineering-missionless-fabric-20261028-v1/PHASE-6-RETIREMENT.md).
 *
 * Runs the same fixed task packet through the modern Ledger run path and emits
 * one JSONL row per fixture with REAL measured metrics: wall duration, worker
 * status, provider-reported token usage, tool-call count, evidence refs and
 * head commit. Nothing here is simulated; metrics come from the worker session
 * itself (`WorkerRun.usage` / `WorkerRun.toolCalls`) via a capturing
 * `WorkerExecutor` wrapped by the exported `workerBackend`, dispatched through
 * the real `LedgerRunExecutor`.
 *
 * The legacy (mission) side of the comparison is captured by
 * `scripts/retirement-baseline-legacy.ts` (deleted with the mission engine; git
 * history keeps it), run in a worktree checked out at the step immediately before
 * the legacy removal (parent of 12162de1); that baseline
 * JSON is compared against this run's rows with `--compare`.
 *
 * Usage:
 *   PI_BENCH_GATEWAY_BASE_URL=... PI_BENCH_GATEWAY_API_KEY=... PI_BENCH_MODEL=provider/model \
 *     node scripts/retirement-benchmark.ts [--only <fixture-id>] [--out <jsonl>] \
 *     [--compare <baseline.json>] [--emit-baseline <baseline.json>] [--timeout-ms N]
 *
 * Fail-closed: missing gateway env exits 2 before any session spawns; any failed
 * fixture makes the process exit 1 even when every other fixture ran.
 */

import { appendFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import type { RunStatus } from "../src/work/runExecutor.ts";
import type { WorkerExecutor, WorkerRequest, WorkerRun } from "../src/workers/WorkerExecutor.ts";

export interface BenchmarkFixture {
  id: string;
  description: string;
  goal: string;
  risk: "low" | "medium" | "high" | "critical";
}

/** The fixed packet. Both paths must run this exact list for the comparison to mean anything. */
export const BENCHMARK_FIXTURES: BenchmarkFixture[] = [
  {
    id: "trivial-hello",
    description: "Trivial task for smoke testing",
    goal: "Print hello world",
    risk: "low",
  },
  {
    id: "code-generation",
    description: "Generate a simple function",
    goal: "Write a TypeScript function that adds two numbers",
    risk: "low",
  },
  {
    id: "multi-step-refactor",
    description: "Multi-step code refactoring task",
    goal: "Refactor a module to use functional patterns",
    risk: "medium",
  },
];

/** One measured run of one fixture on one path. Schema shared with the legacy baseline driver. */
export interface BenchmarkRow {
  task_id: string;
  path: "mission" | "ledger";
  status: "succeeded" | "failed" | "canceled";
  duration_ms: number;
  tokens_input: number | null;
  tokens_output: number | null;
  tokens_total: number | null;
  tool_calls: number | null;
  evidence_refs: number;
  head_commit: string | null;
  model: string | null;
  error: string | null;
}

export interface BenchmarkOptions {
  only: string | null;
  out: string;
  compare: string | null;
  emitBaseline: string | null;
  timeoutMs: number | null;
}

const DEFAULT_OUT = "docs/specs/pi-engineering-missionless-fabric-20261028-v1/benchmarks/runs.jsonl";

/** Parse CLI args; unknown flags are a usage error (exit 2), never ignored. */
export function parseArgs(argv: string[]): BenchmarkOptions {
  const opts: BenchmarkOptions = { only: null, out: DEFAULT_OUT, compare: null, emitBaseline: null, timeoutMs: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new UsageError(`${arg} requires a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case "--only":
        opts.only = next();
        break;
      case "--out":
        opts.out = next();
        break;
      case "--compare":
        opts.compare = next();
        break;
      case "--emit-baseline":
        opts.emitBaseline = next();
        break;
      case "--timeout-ms": {
        const parsed = Number(next());
        if (!Number.isFinite(parsed) || parsed <= 0) throw new UsageError("--timeout-ms must be positive");
        opts.timeoutMs = parsed;
        break;
      }
      default:
        throw new UsageError(`unknown flag ${arg}`);
    }
  }
  return opts;
}

export class UsageError extends Error {}

/** Per-metric delta of the modern run against the baseline row for the same fixture. */
/**
 * Map a RunExecutor outcome status onto the benchmark row status.
 * RunStatus values are the executor's lifecycle states (SUCCEEDED, CANCELED,
 * FAILED, ...), not the worker-level "completed"/"canceled" strings; comparing
 * against the wrong vocabulary silently marks every succeeded run as failed.
 */
export function mapRunStatus(status: RunStatus): BenchmarkRow["status"] {
  return status === "SUCCEEDED" ? "succeeded" : status === "CANCELED" ? "canceled" : "failed";
}

export function rowDelta(modern: BenchmarkRow, baseline: BenchmarkRow): Record<string, number | null> {
  const delta = (key: "duration_ms" | "tokens_total" | "tool_calls"): number | null =>
    modern[key] === null || baseline[key] === null ? null : (modern[key] as number) - (baseline[key] as number);
  return {
    duration_ms: delta("duration_ms"),
    tokens_total: delta("tokens_total"),
    tool_calls: delta("tool_calls"),
    status_changed: modern.status === baseline.status ? 0 : 1,
  };
}

/** Markdown summary: one table per path plus the ledger-vs-mission delta table when both exist. */
export function summarize(rows: BenchmarkRow[], baseline: BenchmarkRow[] | null): string {
  const table = (path: "mission" | "ledger"): string => {
    const subset = rows.filter((row) => row.path === path);
    if (subset.length === 0) return "";
    const lines = [
      `### ${path}`,
      "",
      "| fixture | status | duration_ms | tokens | tool_calls | evidence |",
      "| --- | --- | --- | --- | --- | --- |",
    ];
    for (const row of subset) {
      lines.push(
        `| ${row.task_id} | ${row.status} | ${row.duration_ms} | ${row.tokens_total ?? "n/a"} | ${row.tool_calls ?? "n/a"} | ${row.evidence_refs} |`,
      );
    }
    return `${lines.join("\n")}\n`;
  };
  const parts = [table("ledger"), table("mission")].filter((part) => part !== "");
  if (baseline !== null) {
    const lines = [
      "### ledger vs baseline (pre-removal)",
      "",
      "| fixture | Δduration_ms | Δtokens | Δtool_calls | status changed |",
      "| --- | --- | --- | --- | --- |",
    ];
    for (const modern of rows) {
      const base = baseline.find((row) => row.task_id === modern.task_id);
      if (base === undefined) continue;
      const delta = rowDelta(modern, base);
      lines.push(
        `| ${modern.task_id} | ${delta.duration_ms ?? "n/a"} | ${delta.tokens_total ?? "n/a"} | ${delta.tool_calls ?? "n/a"} | ${delta.status_changed === 1 ? "yes" : "no"} |`,
      );
    }
    parts.push(lines.join("\n"));
  }
  return parts.join("\n");
}

async function write(path: string, contents: string, mode = 0o644): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, { encoding: "utf8", mode });
}

interface GatewayEnv {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  provider: string;
}

function readGatewayEnv(): GatewayEnv {
  const baseUrl = process.env.PI_BENCH_GATEWAY_BASE_URL?.trim() ?? "";
  const apiKey = process.env.PI_BENCH_GATEWAY_API_KEY?.trim() ?? "";
  const modelEnv = process.env.PI_BENCH_MODEL?.trim() ?? "";
  const missing = [
    baseUrl === "" ? "PI_BENCH_GATEWAY_BASE_URL" : null,
    apiKey === "" ? "PI_BENCH_GATEWAY_API_KEY" : null,
    modelEnv === "" ? "PI_BENCH_MODEL" : null,
  ].filter((name): name is string => name !== null);
  if (missing.length > 0) throw new UsageError(`missing required env: ${missing.join(", ")}`);
  const slash = modelEnv.indexOf("/");
  return {
    baseUrl,
    apiKey,
    provider: slash < 0 ? "bench" : modelEnv.slice(0, slash),
    modelId: slash < 0 ? modelEnv : modelEnv.slice(slash + 1),
  };
}

/** Isolated, 0600 agent dir with the gateway provider, same shape as the dogfood script. */
async function writeAgentDir(stateRoot: string, gateway: GatewayEnv): Promise<string> {
  const agentDir = join(stateRoot, "agent");
  await write(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        [gateway.provider]: {
          baseUrl: gateway.baseUrl,
          api: "openai-completions",
          apiKey: gateway.apiKey,
          models: [{ id: gateway.modelId, contextWindow: 262_144, maxTokens: 32_768 }],
        },
      },
    }),
    0o600,
  );
  await write(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: gateway.provider,
      defaultModel: gateway.modelId,
      enabledModels: [`${gateway.provider}/*`],
    }),
    0o600,
  );
  return agentDir;
}

async function main(): Promise<number> {
  let opts: BenchmarkOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`usage: node scripts/retirement-benchmark.ts [options]\n${String(error)}`);
    return 2;
  }
  let gateway: GatewayEnv;
  try {
    gateway = readGatewayEnv();
  } catch (error) {
    console.error(String(error));
    return 2;
  }

  // Isolate state BEFORE the runtime modules read the environment.
  const stateRoot = await mkdtemp(join(tmpdir(), "pi-bench-state-"));
  process.env.PI_ENGINEERING_STATE_DIR = join(stateRoot, "state");
  process.env.PI_ENGINEERING_HOME = join(stateRoot, "home");
  const agentDir = await writeAgentDir(stateRoot, gateway);
  // The key now lives only in the 0600 agent dir; spawned workers inherit process.env.
  delete process.env.PI_BENCH_GATEWAY_API_KEY;

  const { Ledger } = await import("../src/ledger/Ledger.ts");
  const { LedgerRunExecutor, workerBackend } = await import("../src/work/ledgerRunExecutor.ts");
  const { PiWorkerExecutor } = await import("../src/workers/PiWorkerExecutor.ts");

  const worker = new PiWorkerExecutor({ agentDir });
  // Holder object (not a `let`): TS control-flow narrowing does not see closure
  // assignments, which would narrow a bare `let` to `null` at the read sites.
  const captured: { run: WorkerRun | null } = { run: null };
  let startedAt = 0;
  const capturingWorker: WorkerExecutor = {
    run: async (req: WorkerRequest): Promise<WorkerRun> => {
      startedAt = Date.now();
      captured.run = null;
      const run = await worker.run(req);
      captured.run = run;
      return run;
    },
  };
  const executor = new LedgerRunExecutor({
    ledger: Ledger.fromEvents([]),
    backends: { agent: workerBackend(capturingWorker) },
  });

  const benchRoot = join(stateRoot, "work");
  await mkdir(benchRoot, { recursive: true });
  const fixtures = opts.only === null ? BENCHMARK_FIXTURES : BENCHMARK_FIXTURES.filter((f) => f.id === opts.only);
  if (fixtures.length === 0) {
    console.error(`unknown fixture ${opts.only}`);
    return 2;
  }

  console.log(`=== Retirement benchmark: ledger path (measured) ===`);
  console.log(`model: ${gateway.provider}/${gateway.modelId}  fixtures: ${fixtures.length}\n`);

  const rows: BenchmarkRow[] = [];
  let anyFailed = false;
  for (const fixture of fixtures) {
    const workdir = join(benchRoot, fixture.id);
    await mkdir(workdir, { recursive: true });
    const runId = `bench-${fixture.id}-${Date.now()}`;
    console.log(`Running: ${fixture.id} - ${fixture.description}`);
    let status: BenchmarkRow["status"] = "failed";
    let error: string | null = null;
    try {
      const handle = await executor.dispatch({
        taskId: fixture.id,
        runId,
        backend: "agent",
        payload: { task: fixture.goal, cwd: workdir },
        isolation: "none",
        risk: fixture.risk,
        authority: { actor: { kind: "agent", id: "retirement-benchmark" }, generation: 1 },
        ...(opts.timeoutMs !== null ? { timeoutMs: opts.timeoutMs } : {}),
      });
      const outcome = await handle.done;
      status = mapRunStatus(outcome.status);
      if (outcome.error !== undefined) error = outcome.error;
    } catch (caught) {
      error = String(caught);
      status = "failed";
    }
    const run: WorkerRun | null = captured.run;
    const row: BenchmarkRow = {
      task_id: fixture.id,
      path: "ledger",
      status,
      duration_ms: startedAt === 0 ? 0 : Date.now() - startedAt,
      tokens_input: run?.usage?.input ?? null,
      tokens_output: run?.usage?.output ?? null,
      tokens_total: run?.usage?.total ?? null,
      tool_calls: run?.toolCalls ?? null,
      evidence_refs: run?.result.evidence_refs.length ?? 0,
      head_commit:
        typeof run?.result.details?.head_commit === "string" ? (run.result.details.head_commit as string) : null,
      model: run?.usage?.model ?? null,
      error,
    };
    rows.push(row);
    if (status !== "succeeded") anyFailed = true;
    console.log(
      `  ${status === "succeeded" ? "✓" : "✗"} ${status} in ${row.duration_ms}ms, tokens=${row.tokens_total ?? "n/a"}, tool_calls=${row.tool_calls ?? "n/a"}`,
    );
    if (error !== null) console.log(`    error: ${error}`);
  }

  await appendFile(opts.out, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
  console.log(`\nrows appended to ${opts.out}`);

  let baseline: BenchmarkRow[] | null = null;
  if (opts.compare !== null) {
    baseline = JSON.parse(await readFile(opts.compare, "utf8")) as BenchmarkRow[];
  }
  console.log(`\n${summarize(rows, baseline)}`);
  if (opts.emitBaseline !== null) {
    await write(opts.emitBaseline, JSON.stringify(rows, null, 2));
    console.log(`baseline written to ${opts.emitBaseline}`);
  }
  return anyFailed ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(String(error));
      process.exitCode = 1;
    });
}
