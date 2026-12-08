import assert from "node:assert/strict";
import test from "node:test";

import {
  BENCHMARK_FIXTURES,
  type BenchmarkRow,
  UsageError,
  mapRunStatus,
  parseArgs,
  rowDelta,
  summarize,
} from "../../scripts/retirement-benchmark.ts";

const row = (over: Partial<BenchmarkRow>): BenchmarkRow => ({
  task_id: "trivial-hello",
  path: "ledger",
  status: "succeeded",
  duration_ms: 1000,
  tokens_input: 100,
  tokens_output: 50,
  tokens_total: 150,
  tool_calls: 3,
  evidence_refs: 1,
  head_commit: null,
  model: "bench/test",
  error: null,
  ...over,
});

test("fixtures are a unique, valid packet", () => {
  const ids = BENCHMARK_FIXTURES.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const fixture of BENCHMARK_FIXTURES) {
    assert.ok(["low", "medium", "high", "critical"].includes(fixture.risk));
    assert.ok(fixture.goal.length > 0);
  }
});

test("parseArgs defaults and flags", () => {
  const opts = parseArgs([]);
  assert.equal(opts.only, null);
  assert.equal(opts.compare, null);
  assert.equal(opts.emitBaseline, null);
  assert.equal(opts.timeoutMs, null);
  assert.ok(opts.out.includes("benchmarks/runs.jsonl"));

  const full = parseArgs([
    "--only",
    "code-generation",
    "--out",
    "/tmp/x.jsonl",
    "--compare",
    "/tmp/base.json",
    "--emit-baseline",
    "/tmp/base.json",
    "--timeout-ms",
    "60000",
  ]);
  assert.equal(full.only, "code-generation");
  assert.equal(full.out, "/tmp/x.jsonl");
  assert.equal(full.compare, "/tmp/base.json");
  assert.equal(full.emitBaseline, "/tmp/base.json");
  assert.equal(full.timeoutMs, 60000);
});

test("parseArgs rejects unknown flags, missing values, bad timeouts", () => {
  assert.throws(() => parseArgs(["--nope"]), UsageError);
  assert.throws(() => parseArgs(["--only"]), UsageError);
  assert.throws(() => parseArgs(["--timeout-ms", "0"]), UsageError);
  assert.throws(() => parseArgs(["--timeout-ms", "abc"]), UsageError);
});

test("rowDelta measures modern against baseline per metric", () => {
  const delta = rowDelta(
    row({ duration_ms: 1500, tokens_total: 200, tool_calls: 5, status: "succeeded" }),
    row({ duration_ms: 1000, tokens_total: 150, tool_calls: 3, status: "failed" }),
  );
  assert.equal(delta.duration_ms, 500);
  assert.equal(delta.tokens_total, 50);
  assert.equal(delta.tool_calls, 2);
  assert.equal(delta.status_changed, 1);
});

test("rowDelta reports null when either side did not report a metric", () => {
  const delta = rowDelta(row({ tokens_total: null }), row({ tokens_total: 150 }));
  assert.equal(delta.tokens_total, null);
});

test("summarize renders both paths and the baseline delta table", () => {
  const modern = [row({}), row({ task_id: "code-generation", path: "mission", duration_ms: 2000 })];
  const markdown = summarize(modern, [row({ task_id: "trivial-hello", duration_ms: 800 })]);
  assert.ok(markdown.includes("### ledger"));
  assert.ok(markdown.includes("### mission"));
  assert.ok(markdown.includes("### ledger vs baseline (pre-removal)"));
  assert.ok(markdown.includes("| trivial-hello | 200 |"));
  assert.ok(!markdown.includes("code-generation | 200"));
});

test("summarize without a baseline omits the delta table", () => {
  const markdown = summarize([row({})], null);
  assert.ok(!markdown.includes("vs baseline"));
});

test("mapRunStatus maps executor lifecycle states onto row statuses", () => {
  // Regression: the harness once compared RunStatus against the worker-level
  // "completed"/"canceled" strings, marking every succeeded run as failed.
  assert.equal(mapRunStatus("SUCCEEDED"), "succeeded");
  assert.equal(mapRunStatus("CANCELED"), "canceled");
  assert.equal(mapRunStatus("FAILED"), "failed");
  assert.equal(mapRunStatus("RUNNING"), "failed");
  assert.equal(mapRunStatus("PENDING"), "failed");
});
