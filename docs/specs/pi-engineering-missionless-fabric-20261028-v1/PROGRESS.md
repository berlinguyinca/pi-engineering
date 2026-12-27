# MEF PROGRESS — resume point

Updated: 2026-12-07 (Phase 5.5 audit). Update this file at every phase boundary.

**Active work since 2026-12-26:** complete removal of Missions, tracked in [`MISSION-REMOVAL-PLAN.md`](./MISSION-REMOVAL-PLAN.md) (epic #749).

## Setup facts
- Host: bender. Spec ZIP came from the Mac (`ssh macbook-pro`, `~/Downloads/pi-engineering-missionless-fabric-v1-fixed.zip`), copied via scp, sha256 `cd66d4fc304272d809e4db7aeb4586806b249f11dc50ede6199508989cfb6ec8` verified identical on both ends. Archive listing had no absolute or `..` paths.
- Primary checkout `~/IdeaProjects/pi-engineering` is on `fix/pr372-reconstructed-candidate-replay` (63 ahead, untracked work) — **do not touch**.
- MEF worktree: `~/IdeaProjects/pi-engineering-mef`, branch `feat/missionless-fabric`, from `origin/main` 6082fb9.
- Spec lives at `docs/specs/pi-engineering-missionless-fabric-20261028-v1/missionless-fabric/`.
- In-flight overlap to respect: open PR #460 (rollover handoff edge — the start of the Handoff entity; extend it, do not duplicate); branch `feat/mission-live-activity` edits `extensions/index.ts` (hunks near 333-461 and 1927-2223, not the auto-invoke region at ~1094).

## Phase status (updated 2026-12-01)
| Phase | State | Notes |
|-------|-------|-------|
| 0 inventory | done | ENTRYPOINT-MAP, AUDIT-RESULTS, REUSE-MATRIX, EVENT-OWNER-MAP, BASELINE-METRICS.json |
| 1 stop implicit Missions | merged (#463) | default off, `execution.legacy_auto_invoke` restores; now documented as deprecated |
| 2 Task/Session/Run read model | merged (#470) | read-only projection over Ledger + MissionStore |
| 3 run events + completion policy | merged (#476), enforced (#536) | `agent.*` events, heartbeats, `execution.strict_completion` gate, Ledger revision/generation guards |
| 4 delegation preference | merged | `team` advisory |
| 5 UX | merged (`/work`); `/summary`, status row, `/task`, `/team` in flight | Herdr graph read-back in flight |
| 6 canary + retirement | **steps 1-3 SHIPPED; step 4 gate shipped unwired (#769); all children merged; retirement NOT complete** | step 3 #763 2026-12-07; step 4 #769 (gate opt-in, unwired — MissionStore stays write authority); TD slices 2-4 + repair tool #766; benchmark harness #770, rebuilt on the real dispatch path #773, main restored lint/typecheck-green #775; criteria 1-2 waived 2026-12-08 (#767 closed with waiver recorded); remaining: measured criterion-3 run (needs operator `PI_BENCH_GATEWAY_*` env) |

Also merged: Mission pins to the session starting model (#524) with an implicit-pin give-up (#528) and `hold_mission_model` (#525); Ledger lock + fencing (#529, #533); neutral ForkRuntimeSources (#530); task lineage + plan artifact ref (#532); assistant task read (herdr-engineering #519); dashboard model-use (#506, #514).

## Phase 5.5 audit (2026-12-07, issue #756)
Audit of every merged child PR of epic #749 against `PHASE-6-RETIREMENT.md`:

| Child | PR | Verdict |
|-------|----|---------|
| #750 Phase 3 concrete: Ledger `RunExecutor`/`RunQueue`/`EvidencePolicy` | #761 (`fd3539e0`) | **Conformant.** Adds `src/work/ledgerRunExecutor.ts` (+569) implementing the type-only contract of `src/work/runExecutor.ts`, 539 lines of real tests (`work-run-executor.test.ts`); MissionStore untouched; no destructive migration. |
| #751 Phase 6 step 3: remove `mission` tool registration | #763 (`12162de1`) | **Conformant on code; records gap.** `name: "mission"` gone from `src/tools/coreTools.ts`; `/mission` command still registered (`extensions/index.ts`); MissionStore write authority untouched (wording-only diff); mission state still readable (`projectLegacyMissions`); auto-invoke stays advisory. Criteria 1 and 2 have no recorded evidence → remediation **#767**. |
| #752 Phase 6 step 4: MissionStore read-only; DAG/recovery to Ledger | — unmerged | **Pending.** Re-audit at merge. |
| #753 Task Discipline control plane slices 2-4 | — unmerged | **Pending.** Re-audit at merge. |
| #754 Operator repair tool for artifact-lock fail-closed identity error | — unmerged | **Pending.** Re-audit at merge. |
| #755 Large/risky task benchmark (retirement comparison, criterion 3) | — unmerged | **Pending.** Criterion 3 stays "not measured" until this merges. |

Epic acceptance re-check on main at `12162de1`: `grep -rn 'name: "mission"' src/tools/coreTools.ts` empty ✓; LegacyMissionAdapter-era readability preserved via `src/work/legacyMissionAdapter.ts` (`projectLegacyMissions`, `missionWorkState`) ✓; lint/typecheck/tests green on main (Woodpecker pipeline 416) ✓. `PHASE-6-RETIREMENT.md` carries the final per-step status and the criteria block.

## Phase 5.5 audit addendum (2026-12-08, issue #756)
The remaining four children merged after the initial audit; re-audited against `PHASE-6-RETIREMENT.md`:

| Child | PR | Verdict |
|-------|----|---------|
| #752 Phase 6 step 4: MissionStore read-only gate + Ledger DAG reconstruction | #769 (`de544d0d`) | **Conformant.** `src/orchestration/missionStoreGate.ts` is an opt-in write gate, **not wired into the runtime** — MissionStore remains the write authority exactly as the spec's removal order step 4 requires; DAG reconstruction covered by `test/unit/ledger-dag-reconstruction.test.ts`. Observation: wiring the gate is a spec-level change needing operator approval. |
| #753 + #754 Task Discipline slices 2-4 + artifact-lock repair tool | #766 (`2f61d53f`) | **Conformant at surface.** `src/taskDiscipline/{contract,events}.ts`, `src/artifacts/lockDomain.ts` + `src/cli/artifacts.ts` repair path, `docs/operations/task-discipline.md` updated; 379 lines of real tests. |
| #755 retirement benchmark harness | #770, rebuilt #773, cleanup #775 | **Harness only.** `scripts/retirement-benchmark.ts` drives the real `LedgerRunExecutor.dispatch` path with real usage metrics and fail-closed exits (#773); #770's fabricated-interface test was superseded and deleted (#775). Retirement criterion 3 stays **not measured** until a live-model run produces results. |

Epic #749 children all merged/closed. Retirement still cannot be declared complete: criteria 1-2 waived by operator directive 2026-12-08 (#767 closed with the waiver recorded on it — the waiver is not evidence the criteria were satisfied); criterion 3 remains unmeasured. Audit verdict comment updated on #749.

## Phase 6 Step 2 detail (2026-12-01)
- Removed `decideMissionDirective` from `src/orchestration/autoInvoke.ts`
- Removed the legacy auto-invoke directive injection from `extensions/index.ts` `before_agent_start` handler
- The handler now only produces delegation advice (advisory), never a directive to call the mission tool
- Marked `legacy_auto_invoke` as inert in `src/lifecycle/policy.ts` (kept for backward compat with existing YAML)
- Net: -162 lines (5 files changed, 86 insertions, 248 deletions)
- Tests: 28 unit + 7 integration all pass; `tsc --noEmit` clean
- Branch: `feat/mission-retirement-step2`, commit `359bee39`

## Ledger plan record and Work Graph plan edges
`plan.recorded` (payload `{plan_id, revision, digest, steps:[{task_id,title}] (max 50, titles max 120), total_steps, artifact?:{id,version}, supersedes?}`, scope = the plan work item, `plan_id` = `<work_item_id>/<n>`) is written by `Ledger.recordPlan` / `LedgerTransitions.recordPlan` (revision + authority-generation guarded, idempotency key `plan:<plan_id>:<digest>`). Identical steps are a no-op; changed steps mint the next revision which supersedes the last. `EngineeringRuntime.plan()` records it after the tasks exist; a failure is logged and never fails the plan. Old logs replay unchanged (the event is ignored when absent or malformed). Projection (`ledgerTaskRefs` -> `emitTaskRefEdges`): node `plan:<work_item_id>/<n>` (state `open`, or `superseded`), edge `dependency` task -> plan (the contract has no `plans` kind; this is the same edge the Mission side uses), `supersession` new plan -> old plan, and PRs from `work_item.pr_linked` stay `issue_link` task -> pr. Read back through Herdr `getTaskGraph`. Not done: attempt -> pr edges (a PR is linked to a work item, not a run) and a producer for `artifact` (the runtime has no plan artifact ref to pass yet).

## Standing rules
- One branch + one PR per phase. No merge or deploy without the user's OK (flipping a default for every Pi session is sensitive; the user deploys themselves).
- No new `PI_*` env flags (YAML config only). No Pi Forge / Pi-Bolt.
- Performance claims need measured evidence; time-to-first-tool-call needs a live model run and is "not measured" until then.
- herdr-open: baseline state file recorded at task start (scratchpad `state/herdr-open.json`); run `discover` at the very end.