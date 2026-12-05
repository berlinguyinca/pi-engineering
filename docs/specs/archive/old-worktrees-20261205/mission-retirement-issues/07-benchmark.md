# Large/risky task benchmark for retirement comparison

## Goal
Build a benchmark that runs large/risky tasks through both the Mission path and the Ledger path and records measured execution metrics.

## Why
Retirement acceptance requires measured evidence that the Ledger path matches or beats the Mission path. Phase 6 live comparison only covered small fixture tasks. Performance claims need measured evidence; without a large/risky benchmark retirement cannot be justified on performance grounds.

## Acceptance criteria
- [ ] A benchmark script `scripts/retirement-benchmark.ts` runs a fixture set of large/risky tasks through both paths.
- [ ] Harness records `time_to_first_tool_call`, `subagent_launches`, tokens, verification rate per task per path.
- [ ] Results land in `docs/specs/pi-engineering-missionless-fabric-20261028-v1/benchmarks/baseline.json`.
- [ ] The benchmark runs non-blocking in `.woodpecker/ci.yaml`, or is documented operator-run with a baseline.
- [ ] `npm run lint`, `npm run typecheck`, and the benchmark self-test pass.

## Files touched
- `scripts/retirement-benchmark.ts`
- `docs/specs/pi-engineering-missionless-fabric-20261028-v1/benchmarks/baseline.json`
- `test/unit/retirement-benchmark.test.ts`

## Files to read first
- `docs/specs/pi-engineering-missionless-fabric-20261028-v1/PHASE-6-RETIREMENT.md`
- `src/orchestration/broker.ts`
- `src/work/runExecutor.ts`

## Implementation outline
- Define a fixture set of large/risky tasks (multi-hour scope, security-critical diff, cross-repo) as task descriptors.
- Implement a runner dispatching each task via `ExecutionBroker` (Mission path) and `LedgerRunExecutor` (Ledger path), capturing metrics at lifecycle events.
- Aggregate metrics into `baseline.json` with per-task, per-path rows.
- Add a self-test running a trivial task through both paths asserting metrics are recorded.

## Tests required
- `test/unit/retirement-benchmark.test.ts`: harness records all required metrics for a trivial task.


### Primary smoke test
```sh
node --test --import ./test/support/isolatedState.ts test/unit/retirement-benchmark.test.ts
```

## Dependencies
Depends on issue #750
