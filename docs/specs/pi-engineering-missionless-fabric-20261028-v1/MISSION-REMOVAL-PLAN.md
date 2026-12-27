# Mission removal plan

Status: in progress. Epic: #749. Approved by the operator on 2026-12-26.

**Finish line:** nothing under `src/orchestration/` is left, `/mission` and `/mission-status` are gone, and missions
recorded in the past can still be read.

## Where things stand

- `src/orchestration/` was about 39,400 lines when this plan was written.
- `test/unit/mission-retirement-boundary.test.ts` lists every file outside the engine that still imports it. A new
  dependency fails the test, and so does a stale entry, so the list can only shrink. It is the progress measure.
- `src/runtime/EngineeringRuntime.ts` is the hub: it uses 26 engine modules. The next largest user has 5.
- Two places still create missions: the `/mission` orchestrator and `pi-engineering mission submit`.

## The write gate is not ready to switch on

`missionStoreGate.ts` blocks 12 methods. `MissionStore` has 80 public methods that write, found by following calls to
the event-store append. The other 68 include `transitionTask`, `createExecution`, `resumeMission`, `stopMission` and
the lease transitions. Wiring the gate in as it is would stop new missions but leave existing ones writable, and could
stop a running mission halfway through a change.

Step 5 therefore puts the block at the event-store append, where one check covers every writer, including new ones.

## Steps

Each step is its own reviewed PR and leaves `main` working.

| # | Step | Done when |
|---|------|-----------|
| 1 (done, #854) | Move code that is not mission-specific out of the engine: the execution-mode flags, forks and steering, worker time limits, the worker recovery types, and the AutoSpec envelope reader. Add the boundary test. Correct `docs/usage.md`. | These modules live with their users |
| 2 (done, #855) | Move the remaining shared pieces: write-domain rules, model-route types, plan digests and plan review, risk and pin types, workspace resolution. | Only mission features still import the engine |
| 3 (done, #855) | `pi-engineering plan` and its AutoSpec variant record the request, plan revisions, policy and decisions on the Ledger (`src/plan/ledgerPlanStore.ts`). As before, no worker task is created. | Neither opens a `MissionStore` |
| 4 (done, #856) | Remove `pi-engineering mission submit, observe, cancel`, `openManagedAutoSpec` and the pump that started submitted requests. Nothing called them, and they did not work with a running session: `observe` kept reporting `NEW` and `cancel` reported success without stopping the work. | No external way to create a mission is left |
| 5 | First list the unfinished missions: `pi-engineering missions list` shows every one on a machine. Then block writes at the event-store append. Old missions stay readable through `projectLegacyMissions`. | Any write to a mission store is refused, and `/work` still shows old missions |
| 6 | Remove `/mission`, `/mission-status` and the mission displays. `/goal` stops checking for running missions. | No command or screen offers missions |
| 7 | Delete the engine, its tests, scripts and docs. Keep a small reader for old event logs. | The boundary list is empty and `src/orchestration/` is gone |

## Behaviour that must survive

The engine has protections that the Ledger path has to match before step 6. `test/integration/execute-survives.test.ts`
and `test/unit/ledger-transitions.test.ts` (stale owner) test each one on the `/execute` path:

- the original checkout is never written to by a worker
- validation and an independent review are required before promotion
- a stale owner cannot write after losing its lease
- work continues after a restart without repeating finished tasks
- a provider outage pauses work and does not use up attempts
- write-conflicting tasks do not run at the same time

GitHub links, re-review requests and gate decisions are kept on the Ledger (`src/github/ledgerStore.ts`). The mission
store only reads the links of old missions.

## Decisions

Accepted by the operator on 2026-12-27:

1. **Unfinished missions.** After step 5 they can be read but not resumed. They are listed before step 5, and the
   operator finishes or cancels each one.
2. **Planner/worker mode** (`src/plannerWorker/`, `PW-` runs) is a separate engine whose only entry point is
   `/mission`. It stays, and starts from `/execute` instead.
3. **Nightly dogfood.** `release_gate.require.real_mission_dogfood` needs a real mission run each night. The same goals
   run through `/engineer` instead. The setting is renamed and the old name is still accepted.

Removal PRs may merge once CI passes. The PRs for steps 5, 6 and 7 need the operator's approval first.
