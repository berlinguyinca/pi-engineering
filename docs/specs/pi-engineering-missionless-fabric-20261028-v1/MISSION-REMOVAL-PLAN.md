# Mission removal plan

Status: in progress. Epic: #749. Approved by the operator on 2026-12-26.

**Finish line:** nothing under `src/orchestration/` is left, `/mission` and `/mission-status` are gone, and missions
recorded in the past can still be read.

## Where things stand

- `src/orchestration/` was about 39,400 lines when this plan was written.
- `test/unit/mission-retirement-boundary.test.ts` lists every file outside the engine that still imports it. A new
  dependency fails the test, and so does a stale entry, so the list can only shrink. It is the progress measure.
- Since step 5 nothing starts the engine. `src/runtime/EngineeringRuntime.ts` used 26 engine modules; it now opens the
  mission history read-only and nothing else.

- `src/missions/` is the small reader that stays: `OldMissions` replays the recorded events, `why.ts`, `inventory.ts` and
  `cli.ts` answer `missions why` and `missions list`. It has no method that writes. `test/unit/old-missions-reader.test.ts`
  checks it against a real recorded history and what the engine derived from it.

## The write block

`src/platform/eventstore/readOnly.ts` refuses every append on the mission history a runtime opens
(`openOrchestrationNamespace`), so one check covers every writer. Importing a legacy `orchestration.jsonl` still works,
because it copies the file before the history is opened. It replaces `missionStoreGate.ts`, which blocked 12 of the 80
methods that write. `test/integration/missions-read-only.test.ts` covers it.

## Steps

Each step is its own reviewed PR and leaves `main` working.

| # | Step | Done when |
|---|------|-----------|
| 1 (done, #854) | Move code that is not mission-specific out of the engine: the execution-mode flags, forks and steering, worker time limits, the worker recovery types, and the AutoSpec envelope reader. Add the boundary test. Correct `docs/usage.md`. | These modules live with their users |
| 2 (done, #855) | Move the remaining shared pieces: write-domain rules, model-route types, plan digests and plan review, risk and pin types, workspace resolution. | Only mission features still import the engine |
| 3 (done, #855) | `pi-engineering plan` and its AutoSpec variant record the request, plan revisions, policy and decisions on the Ledger (`src/plan/ledgerPlanStore.ts`). As before, no worker task is created. | Neither opens a `MissionStore` |
| 4 (done, #856) | Remove `pi-engineering mission submit, observe, cancel`, `openManagedAutoSpec` and the pump that started submitted requests. Nothing called them, and they did not work with a running session: `observe` kept reporting `NEW` and `cancel` reported success without stopping the work. | No external way to create a mission is left |
| 5 (done) | List the unfinished missions (`pi-engineering missions list`); the operator confirmed them cleared on 2026-12-27. Block writes at the event-store append, take the engine out of the session runtime, and leave `/mission` with `inspect` and `why`. Remove `pi-engineering missions cancel`, the mission strip and the mission dogfood scripts. | Any write to mission history is refused, and `/work` still shows old missions |
| 6 (done) | Remove `/mission`, `/mission-status`, the mission lines in `/engineering-status` and the mission displays (strip, footer text, panel rows). `/goal` never checked missions: it waits for running commands such as `/engineer`, and now says so. Old missions show in `/work`, `/summary` and `pi-engineering missions list` / `why`. | No command or screen offers missions |
| 7 (in progress; approved 2026-12-27) | Delete the engine, its tests, scripts and docs. Keep a small reader for old event logs (`src/missions/`). The engine is deleted; still to do: the leftover names, the two capabilities below, and the caches. Clear the per-mission build caches left in `.pi-eng`: only a running mission freed them. | `src/orchestration/` is gone and nothing imports it |

## Behaviour that must survive

The engine has protections that the Ledger path has to match before step 6. `test/integration/execute-survives.test.ts`
and `test/unit/ledger-transitions.test.ts` (stale owner) test each one on the `/execute` path:

- the original checkout is never written to by a worker
- validation and an independent review are required before promotion
- a stale owner cannot write after losing its lease
- work continues after a restart without repeating finished tasks
- a provider outage pauses work and does not use up attempts
- write-conflicting tasks do not run at the same time

Sessions still advertise the `mission.resumeAfterMaintenance` and `mission.resume.selected-model.v1` capabilities. Check
that the Herdr fleet coordinator does not require them before removing them.

Some opt-in features ran only for missions, so since step 5 they do nothing in a session. Before step 6, each one is
either connected to `/engineer` and `/execute` or removed with its setting:

- `plan_review:` holding workers back until the plan is approved: **connected** to `/execute` and planner/worker runs
  (`src/plan/sessionPlanGate.ts`)
- the AutoSpec design gate and the decision-reference sweep (#510): **connected** to `/engineer`, `/execute` and
  `/tournament`, checked before the merge (`src/verify/completionChecks.ts`)
- the automatic context handoff at the soft, preferred and emergency thresholds (`context_thresholds:`):
  **removed**. Workers compact their own context and every step starts a new session. The code goes with the engine.
- switching to another model when provider quota runs out (`quota_fallbacks:`): **connected** to the worker runs of
  `/engineer`, `/execute <id>` and `/tournament` (`src/runtime/quotaSwitch.ts`)

GitHub links, re-review requests and gate decisions are kept on the Ledger (`src/github/ledgerStore.ts`). The mission
store only reads the links of old missions.

## Decisions

Accepted by the operator on 2026-12-27:

1. **Unfinished missions.** After step 5 they can be read but not resumed. They are listed before step 5, and the
   operator finishes or cancels each one.
2. **Planner/worker mode** (`src/plannerWorker/`, `PW-` runs) is a separate engine. It stays, and starts
   from `/execute <request>` (`/execute PW-<id>` resumes a run) instead of `/mission`.
3. **Nightly dogfood.** The same two goals run through `/engineer`. The setting is now
   `release_gate.require.real_dogfood`; the old name `real_mission_dogfood` is still accepted.

Removal PRs may merge once CI passes. The PRs for steps 5, 6 and 7 need the operator's approval first.
