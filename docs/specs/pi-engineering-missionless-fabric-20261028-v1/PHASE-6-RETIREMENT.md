# Phase 6 — shadow comparison, canary and Mission retirement

Status: **complete (2026-12-27).** The mission engine is deleted (#867) and old missions stay readable. Steps and PRs: [`MISSION-REMOVAL-PLAN.md`](./MISSION-REMOVAL-PLAN.md). The operator approved the removal knowing that criterion 3 was never measured on large or high-risk tasks.

Status recorded on 2026-12-08, kept as history: **all six epic children merged (2026-12-07/08). Criteria 1-2 waived by operator directive 2026-12-08 (#767 closed with the waiver recorded on it). Retirement is NOT complete: criterion 3 has a harness (#773, rebuilt after #770) but no measured live run yet — it needs the operator's `PI_BENCH_GATEWAY_*` env, which no agent session may provision. Phase 5.5 audit: 2026-12-07, addendum same day. 2026-12-08: main restored to lint/typecheck green and the superseded #770 benchmark test dropped (#775).**

> **2026-12-26, operator directive (epic #749, reopened):** Missions are removed completely, including `/mission` and
> `MissionStore`. This supersedes removal step 4 below ("MissionStore is **not** retired by this plan"). The operator
> approved it knowing criterion 3 was never measured on large or high-risk tasks. The work is ordered in
> [`MISSION-REMOVAL-PLAN.md`](./MISSION-REMOVAL-PLAN.md).

## What shipped (merged to main)
- Phase 1: implicit Missions off by default. `execution.legacy_auto_invoke: true` in `engineering.yaml` restores the old behaviour per operator, per repository, or globally. This is the canary/rollback switch; no env flag.
- Phase 2: read-only `LedgerWorkProjection` and `projectLegacyMissions`. Existing Missions stay readable and resumable; `mergeWorkGraphs` reports an id present in two stores as a conflict.
- Phase 3: every worker run is now an `agent.started` / `agent.completed|failed` pair on the Ledger with `run_id`, `session_id`, `task_id`.
- Phase 4: `execution.preference: team` adds a delegation advisory (no Mission). `direct` / `adaptive` leave interactive behaviour unchanged.
- Phase 5: `/work` shows tasks, runs and verification from both stores.

## Shadow comparison (available now)
`PHASE-1-O1-CORPUS.json` compares what the legacy classifier would inject against the new default for a fixed prompt corpus (legacy 3/8, new 0/8). Re-run it after changing the classifier. A live-model comparison (time to first tool call, subagent launches, tokens) is **not measured**: it needs a model session fixture.

## Retirement criteria (all required before any removal)
1. No session in the canary window enabled `legacy_auto_invoke` for a reason other than habit (operator review of the config, not telemetry guesses).
2. `/work` shows zero `conflicts` and no legacy Mission stuck non-terminal that nobody owns.
3. A live-model comparison exists showing no regression in verification outcome rate on the same prompts.
4. Explicit operator approval in writing for each removal step.

## Removal order (each its own reviewed PR, never batched)
1. Mark `legacy_auto_invoke` deprecated in docs. **Done 2026-10-30** (usage.md, policy.ts JSDoc `@deprecated`); nothing removed.
2. Remove the auto-invoke directive text and `decideMissionDirective`'s legacy branch. **Done 2026-12-01** (branch `feat/mission-retirement-step2`, commit `359bee39`): `decideMissionDirective` removed from `autoInvoke.ts`, legacy directive injection removed from `extensions/index.ts`, `legacy_auto_invoke` marked inert in `policy.ts`. Net -162 lines. 28 unit + 7 integration tests pass.
3. Stop registering the `mission` tool only after step 1 criteria hold; `/mission` stays as an explicit command. **Shipped 2026-12-07 (PR #763, child #751): tool registration removed, `/mission` command retained (`extensions/index.ts`), MissionStore write authority untouched. Criteria at merge: 4 satisfied (operator-authored epic #749 + child #751); 1 and 2 records outstanding — see #767.**
4. MissionStore is **not** retired by this plan: it remains the write authority for existing Missions and for explicit `/mission` runs. **2026-12-08 (child #752, PR #769):** `src/orchestration/missionStoreGate.ts` ships an opt-in write gate (gated methods throw `MissionStoreReadOnlyError`); it is **not wired into the runtime**, so write authority is preserved. Wiring the gate is a spec-level change and needs operator approval.

## Retirement criteria status (recorded 2026-12-07, Phase 5.5 audit)
1. Canary-window operator review of `legacy_auto_invoke`: **waived 2026-12-08** — operator directive recorded on #767; no retroactive record produced.
2. `/work` zero conflicts and no unowned stuck non-terminal legacy Mission: **waived 2026-12-08** — same directive on #767.
3. Live-model comparison: **not measured**. The harness shipped (child #755) and was rebuilt by PR #773 — `scripts/retirement-benchmark.ts` now drives the real `LedgerRunExecutor.dispatch` path with a gateway-backed worker, real usage metrics, and fail-closed exits; PR #770's harness (and its fabricated-interface test) were superseded, and #775 deleted the leftover test that kept `typecheck` red. The criterion is met only by an actual measured run against a live model session (`PI_BENCH_GATEWAY_BASE_URL` / `PI_BENCH_GATEWAY_API_KEY` / `PI_BENCH_MODEL`), which has not happened yet.
4. Explicit operator approval in writing per removal step: **satisfied for step 3** via epic #749 and child #751; steps 1-2 approvals were the 2026-10-30 / 2026-12-01 records above.

## Explicitly not done
- No Mission code, state or events were removed or migrated.
- `authority_generation` (envelope) and `expected_revision` (append guard) are enforced under a cross-process lockfile (`<ledger>.lock`, `src/ledger/fileLock.ts`); a stale writer gets `LedgerRevisionConflictError` / `LedgerAuthorityStaleError` and nothing is written. Revision is per work item. The typed helpers take an optional `LedgerWriteOptions` (guard + authority_generation), and the multi-event ones (`createCandidate`, `promoteCandidate`, `recordEvidence`) append all their events under one lock acquisition or none.
- `RunExecutor` / `RunQueue` / `EvidencePolicy` interfaces extracted in `src/work/runExecutor.ts` (Phase 3 seam, commit `d56e212f`). These are type-only contracts with no runtime coupling to MissionStore. The existing `ExecutionBroker`, `MissionScheduler`, and `CompletionGate` remain the Mission-side implementations; a Ledger-side implementation can satisfy the same contract.

## Pin migration note (existing active Missions)
- `seedFromStartingModel` (`src/runtime/operatorModelPin.ts`) runs at a Mission's next dispatch in a session that owns it. A pre-existing **active** Mission with no pin and no recorded operator decision gets the session's starting model persisted as an **implicit** pin (`implicit: true`, plus `operator_model_decided_at`). Terminal Missions, Missions that already have a pin or a decision (including a release), and sessions with no starting model are left untouched. That is the only stored-state change.
- Effect: while `execution.hold_mission_model` is true (default) the Mission stays on that model, and a model that becomes unavailable fails the task with its real error instead of failing over. An explicit operator choice (`/model`, `--model auto`) still wins and replaces or clears the implicit pin.
- Opt out: set `execution.hold_mission_model: false` in `engineering.yaml` (global or repository). The router then fails over as before. The implicit pin is still written (the flag controls holding, not seeding); it no longer prevents failover.

## Ledger completion gate and write guards
- `execution.strict_completion` (default true): a Ledger task or work item is only marked completed when `evaluateWorkCompletion` agrees over the work read model. Otherwise it is recorded blocked (`task.blocked` with a `reason`, or the work item as BLOCKED with `blocked_reason`) and `/work` prints the reason. `false` restores unchecked completion.
- Status transitions on the Ledger path (`src/runtime/ledgerTransitions.ts`) write with `expected_revision` (one re-read and re-evaluation on `LedgerRevisionConflictError`, then an error) and with the runtime's `authority_generation`, a per-ledger persisted counter claimed at `EngineeringRuntime.open` (`<ledger>.generation`, same "epoch survives release" idea as MissionStore lease epochs). Mission lease generations are per Mission and Ledger work has none.
