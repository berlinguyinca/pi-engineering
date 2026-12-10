/**
 * Retirement benchmark BASELINE driver for the legacy (mission) path.
 *
 * Phase 6 retirement criterion 3 requires a measured comparison against the
 * step immediately before the legacy removal. This driver runs the same fixed
 * fixture packet as `scripts/retirement-benchmark.ts` through the OLD
 * ExecutionBroker/MissionStore path and emits the same BenchmarkRow schema with
 * `path: "mission"`. It must be executed in a worktree checked out at the
 * parent of 12162de1 (the removal commit), because the broker and mission
 * store no longer exist on main:
 *
 *   git worktree add ~/pi-eng-baseline <parent-of-12162de1>
 *   cp scripts/retirement-baseline-legacy.ts <that worktree>/scripts/
 *   PI_BENCH_GATEWAY_BASE_URL=... PI_BENCH_GATEWAY_API_KEY=... PI_BENCH_MODEL=... \
 *     node scripts/retirement-baseline-legacy.ts --out baseline.json
 *
 * Metrics are real: wall duration around broker.execute + handle.result(), and
 * provider-reported usage/toolCalls carried on the old ExecutionOutcome.
 * Fail-closed: missing gateway env exits 2; any failed fixture exits 1.
 */

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";

export interface LegacyFixture {
  id: string;
  description: string;
  goal: string;
  risk: "low" | "medium" | "high" | "critical";
}

/** Must stay byte-identical in purpose to BENCHMARK_FIXTURES in retirement-benchmark.ts. */
export const LEGACY_FIXTURES: LegacyFixture[] = [
  { id: "trivial-hello", description: "Trivial task for smoke testing", goal: "Print hello world", risk: "low" },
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

export interface LegacyRow {
  task_id: string;
  path: "mission";
  status: "succeeded" | "failed" | "canceled";
  duration_ms: number;
  tokens_input: number | null;
  tokens_output: number | null;
  tokens_total: number | null;
  tool_calls: number | null;
  evidence_refs: number;
  head_commit: null;
  model: string | null;
  error: string | null;
}

class UsageError extends Error {}

function argOf(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index < 0 ? undefined : argv[index + 1];
}

function readGatewayEnv(): { baseUrl: string; apiKey: string; provider: string; modelId: string } {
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

async function write(path: string, contents: string, mode = 0o644): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, { encoding: "utf8", mode });
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const out = argOf(argv, "--out");
  if (out === undefined) {
    console.error("usage: node scripts/retirement-baseline-legacy.ts --out <baseline.json> [--only <fixture-id>]");
    return 2;
  }
  const only = argOf(argv, "--only") ?? null;
  let gateway: ReturnType<typeof readGatewayEnv>;
  try {
    gateway = readGatewayEnv();
  } catch (error) {
    console.error(String(error));
    return 2;
  }

  const stateRoot = await mkdtemp(join(tmpdir(), "pi-bench-legacy-"));
  process.env.PI_ENGINEERING_STATE_DIR = join(stateRoot, "state");
  process.env.PI_ENGINEERING_HOME = join(stateRoot, "home");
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
  delete process.env.PI_BENCH_GATEWAY_API_KEY;

  const { MissionStore } = await import("../src/orchestration/missionStore.ts");
  const { ExecutionBroker } = await import("../src/orchestration/broker.ts");
  const { PiWorkerExecutor } = await import("../src/workers/PiWorkerExecutor.ts");

  const worker = new PiWorkerExecutor({ agentDir });
  const benchRoot = join(stateRoot, "work");
  await mkdir(benchRoot, { recursive: true });

  // Minimal AgentRunner over the real worker seam; maps WorkerRun -> the old
  // ExecutionOutcome shape the broker records.
  const agentRunner = {
    runAgent: async (input: {
      role: string;
      objective: string;
      worktree?: string | null;
      sessionId?: string;
      signal: AbortSignal;
    }) => {
      const run = await worker.run({
        role: "implementer",
        task: input.objective,
        tools: [],
        cwd: input.worktree ?? benchRoot,
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        signal: input.signal,
      });
      return {
        executionId: input.sessionId ?? "legacy",
        exitStatus: run.result.status === "completed" ? "completed" : "failed",
        summary: run.result.summary,
        artifactRefs: [...run.result.evidence_refs],
        usage: {
          input: run.usage?.input ?? null,
          output: run.usage?.output ?? null,
          total: run.usage?.total ?? null,
          model: run.usage?.model ?? null,
        },
        ...(run.toolCalls !== undefined ? { toolCalls: run.toolCalls } : {}),
      };
    },
  };

  const store = MissionStore.fromEvents([]);
  const broker = new ExecutionBroker({ store, backends: { agent: agentRunner } });

  const fixtures = only === null ? LEGACY_FIXTURES : LEGACY_FIXTURES.filter((f) => f.id === only);
  if (fixtures.length === 0) {
    console.error(`unknown fixture ${only}`);
    return 2;
  }

  console.log(`=== Retirement benchmark: LEGACY (mission) baseline, measured ===`);
  console.log(`model: ${gateway.provider}/${gateway.modelId}  fixtures: ${fixtures.length}\n`);

  const rows: LegacyRow[] = [];
  let anyFailed = false;
  for (const fixture of fixtures) {
    const workdir = join(benchRoot, fixture.id);
    await mkdir(workdir, { recursive: true });
    console.log(`Running: ${fixture.id} - ${fixture.description}`);
    const startedAt = Date.now();
    let row: LegacyRow | null = null;
    try {
      const mission = store.createMission({
        title: fixture.id,
        goal: fixture.goal,
        user_request: fixture.goal,
        repository: workdir,
        base_ref: "",
        risk_profile: fixture.risk,
        workflow_class: "engineering",
      });
      const task = store.createTask({
        mission_id: mission.mission_id,
        kind: "agent",
        role: "implementer",
        objective: fixture.goal,
        mutates_repo: false,
        isolation: "none",
      });
      const handle = await broker.execute({
        taskId: task.task_id,
        missionId: mission.mission_id,
        kind: "agent",
        objective: fixture.goal,
        isolation: "none",
        mutatesRepo: false,
      });
      const outcome = await handle.result();
      const usage = outcome.usage ?? {};
      row = {
        task_id: fixture.id,
        path: "mission",
        status:
          outcome.exitStatus === "completed" ? "succeeded" : outcome.exitStatus === "canceled" ? "canceled" : "failed",
        duration_ms: Date.now() - startedAt,
        tokens_input: typeof usage.input === "number" ? usage.input : null,
        tokens_output: typeof usage.output === "number" ? usage.output : null,
        tokens_total: typeof usage.total === "number" ? usage.total : null,
        tool_calls: typeof outcome.toolCalls === "number" ? outcome.toolCalls : null,
        evidence_refs: outcome.artifactRefs.length,
        head_commit: null,
        model: typeof usage.model === "string" ? usage.model : null,
        error: null,
      };
    } catch (caught) {
      row = {
        task_id: fixture.id,
        path: "mission",
        status: "failed",
        duration_ms: Date.now() - startedAt,
        tokens_input: null,
        tokens_output: null,
        tokens_total: null,
        tool_calls: null,
        evidence_refs: 0,
        head_commit: null,
        model: null,
        error: String(caught),
      };
    }
    rows.push(row);
    if (row.status !== "succeeded") anyFailed = true;
    console.log(
      `  ${row.status === "succeeded" ? "✓" : "✗"} ${row.status} in ${row.duration_ms}ms, tokens=${row.tokens_total ?? "n/a"}, tool_calls=${row.tool_calls ?? "n/a"}`,
    );
    if (row.error !== null) console.log(`    error: ${row.error}`);
  }

  await write(out, JSON.stringify(rows, null, 2));
  console.log(`\nbaseline written to ${out}`);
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
