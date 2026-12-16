# Acceptance contract - parallel CI test suites (pi-engineering)
Source: coordinator brief 2026-12-16 (BRIEF-COMMON + task). Target: berlinguyinca/pi-engineering, branch ci/parallel-test-workflows, CI ci.metabolomics.us repo 121.
(Root ACCEPTANCE.md belongs to an earlier task and is left alone.)

| # | Criterion | Verification | Status |
|---|---|---|---|
| A1 | Wall time about 16 min (baseline median 34.9, p90 41.2) | pipeline numbers on the PR, workflow start/finish from the API | open |
| A2 | Layout choice (workflows vs steps) measured and justified | step timings of baseline pipelines 544-551 (install 0.5 min) | open |
| A3 | Each shard has its own TMPDIR, venv, ports, coverage output; cleanup touches only its own | log lines of two concurrent pipelines; cleanup removes exact paths | open |
| A4 | No test lost/run twice: counts equal the baseline; CI fails if a gated omp file is in no shard | omp-shards.txt check + tests totals vs pipeline 551 | open |
| A5 | Aggregate workflow `ci` (same name) depends on all shards, fails if one fails or is missing | pipeline log | open |
| A6 | cpus/mem labels sized from measured peak (x1.5) | resource-report step output | open |
| A7 | No test expectation changed, nothing skipped | diff review | open |
| D1 | typecheck + lint exit 0 | npm run typecheck / biome check | open |
| D2 | local tests touched pass | node --test on woodpecker-variable-refs, cav-* | open |
| D3 | CI green on last commit | Woodpecker API | open |

Out of scope: runner/dispatcher/Ansible, release tooling (stage-release.py, deploy/* branches), release-gate.yaml.
