# Phase 6 Step 4: MissionStore read-only; port DAG/recovery to Ledger

## Goal
Make `MissionStore` read-only for new writes and port DAG scheduling and recovery to the Ledger-backed path.

## Why
Phase 6 retirement requires the Mission subsystem to stop being the write authority. `src/orchestration/missionStore.ts` (~4,668 lines) still owns DAG state and recovery. The Ledger already carries task/run events and `src/work/ledgerProjection.ts` projects them. Porting DAG/recovery to the Ledger freezes `MissionStore` into a read-only historical record.

## Acceptance criteria
- [ ] `MissionStore` exposes no public write methods for new missions; reads and `LegacyMissionAdapter` remain.
- [ ] A test replays a Ledger event log and reconstructs the same DAG state `MissionStore` held.
- [ ] `src/orchestration/scheduler.ts` reads DAG state from the Ledger projection, not `MissionStore` writes.
- [ ] `npm run lint`, `npm run typecheck`, and the orchestration test suites pass.

## Files touched
- `src/orchestration/missionStore.ts`
- `src/orchestration/scheduler.ts`
- `src/work/ledgerProjection.ts`

## Files to read first
- `docs/specs/pi-engineering-missionless-fabric-20261028-v1/PHASE-6-RETIREMENT.md`
- `src/orchestration/missionStore.ts`
- `src/work/ledgerProjection.ts`

## Implementation outline
- Identify the write surface of `MissionStore` and gate new-write entry points behind a read-only flag or remove them.
- Map each DAG mutation to a Ledger event; extend `ledgerProjection.ts` to reconstruct DAG edges/nodes.
- Switch `scheduler.ts` to consume the projected DAG instead of `MissionStore` mutators.
- Keep `LegacyMissionAdapter` reading the frozen store for historical missions.

## Tests required
- Ledger replay test: projected DAG equals the store's prior state.
- Scheduler test: recovery path uses the Ledger-derived DAG.


### Primary smoke test
```sh
grep -rn "createMission\|appendMission" src/orchestration/missionStore.ts | grep -cv "read\|get\|load"
```

## Dependencies
Depends on issue #750
