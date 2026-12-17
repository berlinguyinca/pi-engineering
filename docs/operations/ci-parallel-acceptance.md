# Acceptance contract - parallel CI test suites (pi-engineering)
Source: coordinator brief 2026-12-16. Target: berlinguyinca/pi-engineering PR #814, branch ci/parallel-test-workflows, Woodpecker repo 121.
Evidence is from pipelines 558, 560 (PR) and 561 (manual, concurrent with 560) on head 4f1f9a99.

| # | Criterion | Evidence | Status |
|---|---|---|---|
| A1 | Wall time about 16 min (baseline median 34.9, p90 41.2) | pipeline 560: 8.2 min, 561: 9.2 min (API finished-started; coordinator measured 8.7 / 10.1 push-to-finish) | done |
| A2 | Layout choice measured and justified | baseline 544-551 install 0.5 min; shards install 0.2-0.5 min each; separate workflows chosen (own allocation, workspace, node_modules). Parallel-steps layout was not built or timed | done (alternative not timed) |
| A3 | Own TMPDIR, venv, ports; cleanup only touches own paths | 560/561 logs: TMPDIR=/tmp/pe-t-4108981530-560-test-integration vs -561-; venv pe-venv-...-560-/-561-; cleanup-shard removed exactly those; CAV tests use freePort() | done |
| A4 | No test lost or run twice | omp: baseline 70 gated + 27 golden; shards 50 + 20 + 27, 0 skipped. Integration 1318 tests / 1305 pass / 13 skipped, equal to baseline. Coverage 7455 vs baseline 7456: pipeline 551 ran commit 9561a182 (branch fix/snapshot-lock-enoent, not in main) which adds the test "a lock is acquired in a directory that does not yet exist" in test/unit/snapshot-publisher-lock.test.ts; main 71e6a645 (this branch's base) lacks it. This PR adds/removes no test. omp-real-tests.sh fails when a gated file is in no shard | done |
| A5 | Aggregate `ci` depends on all shards, same name | pipeline 560: ci success; 556 and 559 showed it failing when a shard failed | done |
| A6 | Labels sized from measured peak x 1.5 | resource-report step, pipeline 558; see docs/operations/ci.md | done |
| A7 | No expectation changed, nothing skipped | diff touches test files only to replace random port ranges with a kernel-chosen free port (and a comment) | done |
| D1 | typecheck + lint exit 0 | npm run typecheck, biome check . after last change | done |
| D2 | Touched local tests pass | woodpecker-variable-refs and cav-* ran green locally and in CI | done |
| D3 | CI green on last commit | pipelines 560 and 561, head 4f1f9a99 | done |

Known flake seen once (pipeline 559): CommandVerifier stall test in verify-quarantine-wiring, passed in 558/560/561. One unexplained coverage exit 1 in 554 (no report printed), not seen again.
Out of scope: runner, dispatcher, Ansible, release tooling, release-gate.yaml.
