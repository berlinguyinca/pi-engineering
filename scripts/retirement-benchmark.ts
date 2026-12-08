/**
 * Retirement Benchmark: Ledger-path execution baseline (issue #755).
 *
 * Runs a fixed fixture set through the Ledger path (LedgerRunExecutor +
 * Ledger) and records measured execution metrics for comparison against a
 * future Mission-path or live-model baseline. The Mission path requires
 * ExecutionBroker integration and is out of scope; the live-model comparison
 * (retirement criterion 3) still needs a model session fixture.
 *
 * The executor runs against the repo's FakeWorkerExecutor: each fake run is a
 * real LedgerRunExecutor dispatch with real Ledger event recording
 * (agent.started / agent.completed), so the measured latency is the actual
 * dispatch-to-outcome path minus any model work.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Ledger } from "../src/ledger/Ledger.ts";
import { LedgerRunExecutor } from "../src/work/ledgerRunExecutor.ts";
import type { RunExecutor, RunHandle, RunOutcome } from "../src/work/runExecutor.ts";
import { FakeWorkerExecutor } from "../src/workers/FakeWorkerExecutor.ts";

export interface BenchmarkMetrics {
  task_id: string;
  path: "mission" | "ledger";
  time_to_first_tool_call_ms: number | null;
  subagent_launches: number;
  tokens_used: number;
  /** Fraction of verification events that passed (0.0 to 1.0). */
  verification_rate: number;
  total_duration_ms: number;
  status: "succeeded" | "failed" | "canceled";
  /** Ledger event ids recorded for the run, for auditability. */
  ledger_events: string[];
  timestamp: string;
}

export interface BenchmarkFixture {
  id: string;
  description: string;
  goal: string;
  risk: "low" | "medium" | "high" | "critical";
}

/**
 * Fixture set of tasks for benchmarking. Subagent counts are not measured on
 * the fake-worker path; the fields the harness can measure honestly are.
 */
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

const BENCHMARK_ACTOR_ID = "retirement-benchmark";

/**
 * Metrics collector backed by real observations from the dispatch path.
 */
export class MetricsCollector {
  private startTime = 0;
  private firstToolCallTime: number | null = null;
  private toolCallCount = 0;
  private subagentLaunchCount = 0;
  private tokenCount = 0;
  private verificationEvents = 0;
  private totalVerificationEvents = 0;
  private recordedEvents: string[] = [];

  start(): void {
    this.startTime = Date.now();
    this.firstToolCallTime = null;
    this.toolCallCount = 0;
    this.subagentLaunchCount = 0;
    this.tokenCount = 0;
    this.verificationEvents = 0;
    this.totalVerificationEvents = 0;
    this.recordedEvents = [];
  }

  /** Called from inside the worker handler: the run's first tool call. */
  recordToolCall(): void {
    if (this.firstToolCallTime === null) {
      this.firstToolCallTime = Date.now();
    }
    this.toolCallCount++;
  }

  recordSubagentLaunch(): void {
    this.subagentLaunchCount++;
  }

  recordTokens(count: number): void {
    this.tokenCount += count;
  }

  recordVerification(passed: boolean): void {
    this.totalVerificationEvents++;
    if (passed) {
      this.verificationEvents++;
    }
  }

  /** Append a Ledger event id observed during the run. */
  recordLedgerEvent(id: string): void {
    this.recordedEvents.push(id);
  }

  getToolCallCount(): number {
    return this.toolCallCount;
  }

  getMetrics(
    taskId: string,
    path: "mission" | "ledger",
    status: "succeeded" | "failed" | "canceled",
  ): BenchmarkMetrics {
    const endTime = Date.now();
    return {
      task_id: taskId,
      path,
      time_to_first_tool_call_ms: this.firstToolCallTime !== null ? this.firstToolCallTime - this.startTime : null,
      subagent_launches: this.subagentLaunchCount,
      tokens_used: this.tokenCount,
      verification_rate: this.totalVerificationEvents > 0 ? this.verificationEvents / this.totalVerificationEvents : 0,
      total_duration_ms: endTime - this.startTime,
      status,
      ledger_events: [...this.recordedEvents],
      timestamp: new Date().toISOString(),
    };
  }
}

/**
 * Build an executor whose fake worker reports each invocation to the
 * collector, so "time to first tool call" is a real measurement of when the
 * backend first ran, not a fixture guess.
 */
export function buildBenchmarkExecutor(ledger: Ledger, collector: MetricsCollector): RunExecutor {
  const worker = new FakeWorkerExecutor({
    implementer: () => {
      collector.recordToolCall();
      // FakeWorkerExecutor charges a fixed usage per run (1000 in + 500 out).
      collector.recordTokens(1500);
      return { status: "completed" as const, summary: "benchmark task completed" };
    },
  });
  return new LedgerRunExecutor({ ledger, worker });
}

/**
 * Run one fixture through the Ledger path with metrics collection.
 */
export async function runLedgerPath(
  fixture: BenchmarkFixture,
  collector: MetricsCollector,
  executor: RunExecutor,
  ledger: Ledger,
): Promise<{ outcome: RunOutcome; workItemId: string }> {
  const actor = { type: "system" as const };

  const workItem = await ledger.createWorkItem(fixture.goal, fixture.risk, [], actor);

  const request = {
    taskId: workItem.id,
    runId: `bench-${fixture.id}-${Date.now()}`,
    backend: "agent" as const,
    payload: { task: fixture.goal, role: "implementer" as const, cwd: process.cwd() },
    isolation: "none" as const,
    risk: fixture.risk,
    authority: { actor: { kind: "system" as const, id: BENCHMARK_ACTOR_ID }, generation: 1 },
  };

  collector.start();
  const handle: RunHandle = await executor.dispatch(request);

  const outcome = await handle.done;

  // The fake worker never launches subagents; record what actually happened.
  collector.recordVerification(outcome.status === "SUCCEEDED");

  for (const event of ledger.events(workItem.id)) {
    collector.recordLedgerEvent(event.event_id);
  }

  return { outcome, workItemId: workItem.id };
}

/**
 * Main benchmark runner.
 */
export async function runBenchmark(): Promise<BenchmarkMetrics[]> {
  const results: BenchmarkMetrics[] = [];
  const collector = new MetricsCollector();

  const ledger = Ledger.fromEvents([]);
  const executor = buildBenchmarkExecutor(ledger, collector);

  console.log("=== Retirement Benchmark: Ledger Path ===");
  console.log(`Running ${BENCHMARK_FIXTURES.length} fixtures\n`);

  for (const fixture of BENCHMARK_FIXTURES) {
    console.log(`Running: ${fixture.id} - ${fixture.description}`);

    try {
      const { outcome } = await runLedgerPath(fixture, collector, executor, ledger);
      const status =
        outcome.status === "SUCCEEDED" ? "succeeded" : outcome.status === "CANCELED" ? "canceled" : "failed";
      const metrics = collector.getMetrics(fixture.id, "ledger", status);
      results.push(metrics);
      console.log(`  ${status === "succeeded" ? "✓" : "✗"} ${status} in ${metrics.total_duration_ms}ms`);
      console.log(`  - First tool call: ${metrics.time_to_first_tool_call_ms}ms`);
      console.log(`  - Tokens used: ${metrics.tokens_used}`);
      console.log(`  - Ledger events: ${metrics.ledger_events.length}\n`);
    } catch (error) {
      console.error(`  ✗ Failed: ${error}\n`);
      results.push(collector.getMetrics(fixture.id, "ledger", "failed"));
    }
  }

  return results;
}

export const DEFAULT_BASELINE_PATH = join(
  "docs",
  "specs",
  "pi-engineering-missionless-fabric-20261028-v1",
  "benchmarks",
  "baseline.json",
);

/**
 * Write the baseline.json artifact.
 */
export async function writeBaseline(results: BenchmarkMetrics[], targetPath = DEFAULT_BASELINE_PATH): Promise<void> {
  const baseline = {
    version: 1,
    generated_at: new Date().toISOString(),
    harness: "ledger-path-fake-worker",
    note: "Latency excludes model work (fake worker). Live-model comparison for retirement criterion 3 is not measured.",
    fixtures: BENCHMARK_FIXTURES,
    results,
  };

  await mkdir(join(targetPath, ".."), { recursive: true });
  await writeFile(targetPath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  console.log(`\n✓ Baseline written to ${targetPath}`);
}

// Run if executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  runBenchmark()
    .then((results) => writeBaseline(results))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
