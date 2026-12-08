/**
 * Issue #755: Retirement Benchmark Tests.
 *
 * Exercises the benchmark harness against the real Ledger and the real
 * LedgerRunExecutor dispatch path (with the repo's FakeWorkerExecutor as the
 * worker backend), verifying that the harness records honest, complete
 * metrics and writes a well-formed baseline artifact.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BENCHMARK_FIXTURES,
  type BenchmarkMetrics,
  MetricsCollector,
  buildBenchmarkExecutor,
  runBenchmark,
  runLedgerPath,
  writeBaseline,
} from "../../scripts/retirement-benchmark.ts";
import { Ledger } from "../../src/ledger/Ledger.ts";
import { LedgerRunExecutor } from "../../src/work/ledgerRunExecutor.ts";

test("Retirement Benchmark - runLedgerPath measures a real dispatch with complete metrics", async () => {
  const ledger = Ledger.fromEvents([]);
  const collector = new MetricsCollector();
  const executor = buildBenchmarkExecutor(ledger, collector);

  const fixture = BENCHMARK_FIXTURES[0];
  assert.ok(fixture, "fixture set must not be empty");

  const { outcome, workItemId } = await runLedgerPath(fixture, collector, executor, ledger);

  assert.equal(outcome.status, "SUCCEEDED", "benchmark run should succeed on the fake worker path");
  assert.equal(outcome.runId.startsWith(`bench-${fixture.id}-`), true, "runId should carry the fixture id");

  const metrics = collector.getMetrics(fixture.id, "ledger", "succeeded");
  assert.equal(metrics.task_id, fixture.id);
  assert.equal(metrics.path, "ledger");
  assert.equal(metrics.time_to_first_tool_call_ms !== null, true, "first tool call time must be measured");
  assert.ok(metrics.time_to_first_tool_call_ms! >= 0, "first tool call time must be non-negative");
  assert.equal(metrics.total_duration_ms >= 0, true, "duration must be non-negative");
  assert.equal(metrics.subagent_launches, 0, "fake worker launches no subagents");
  assert.equal(metrics.verification_rate, 1, "successful run verifies at rate 1");
  assert.ok(metrics.tokens_used > 0, "tokens used should be recorded from the worker run");
  assert.ok(metrics.ledger_events.length >= 2, "run must record agent lifecycle events on the ledger");
  assert.ok(
    ledger.events(workItemId).some((event) => event.type === "agent.completed"),
    "ledger must carry the agent.completed event for the work item",
  );
});

test("Retirement Benchmark - failed outcome records failed verification", async () => {
  const ledger = Ledger.fromEvents([]);
  const collector = new MetricsCollector();
  // No worker configured: a "review" dispatch has no backend and must fail.
  const executor = new LedgerRunExecutor({ ledger });

  const workItem = await ledger.createWorkItem("unbackendable task", "low", [], { type: "system" });
  collector.start();
  const handle = await executor.dispatch({
    taskId: workItem.id,
    runId: "bench-fail-1",
    backend: "review",
    payload: { task: "unbackendable task", cwd: process.cwd() },
    isolation: "none",
    risk: "low",
    authority: { actor: { kind: "system", id: "benchmark-test" }, generation: 1 },
  });
  const outcome = await handle.done;
  collector.recordVerification(outcome.status === "SUCCEEDED");

  assert.equal(outcome.status, "FAILED", "dispatch without a backend must fail");
  const metrics = collector.getMetrics("unbackendable", "ledger", "failed");
  assert.equal(metrics.verification_rate, 0, "failed run verifies at rate 0");
});

test("Retirement Benchmark - full run produces one metric per fixture", async () => {
  const results = await runBenchmark();
  assert.equal(results.length, BENCHMARK_FIXTURES.length, "one metric per fixture");
  for (const metrics of results) {
    assert.equal(metrics.status, "succeeded", `fixture ${metrics.task_id} should succeed`);
    assert.equal(metrics.path, "ledger");
    assert.equal(metrics.time_to_first_tool_call_ms !== null, true);
    assert.ok(metrics.ledger_events.length >= 2);
  }
});

test("Retirement Benchmark - baseline artifact is complete and well-formed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "retirement-baseline-"));
  try {
    const target = join(dir, "benchmarks", "baseline.json");
    const results: BenchmarkMetrics[] = [
      {
        task_id: "fixture-x",
        path: "ledger",
        time_to_first_tool_call_ms: 12,
        subagent_launches: 0,
        tokens_used: 1500,
        verification_rate: 1,
        total_duration_ms: 40,
        status: "succeeded",
        ledger_events: ["evt-1", "evt-2"],
        timestamp: new Date().toISOString(),
      },
    ];
    await writeBaseline(results, target);

    const raw = await readFile(target, "utf8");
    const baseline = JSON.parse(raw) as {
      version: number;
      generated_at: string;
      harness: string;
      fixtures: unknown[];
      results: BenchmarkMetrics[];
    };
    assert.equal(baseline.version, 1);
    assert.equal(typeof baseline.generated_at, "string");
    assert.equal(baseline.harness, "ledger-path-fake-worker");
    assert.equal(baseline.fixtures.length, BENCHMARK_FIXTURES.length);
    assert.equal(baseline.results.length, 1);
    assert.equal(baseline.results[0]?.task_id, "fixture-x");
    assert.equal(baseline.results[0]?.verification_rate, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
