# Epic: Complete Mission retirement — finish the Missionless Execution Fabric

## Goal
Retire the Mission subsystem by landing the remaining Phase 6 retirement steps, Ledger-side run execution, and Task Discipline slices.

## Why
Steps 1-2 of Phase 6 shipped (deprecation docs + auto-invoke directive removal, PR #747 merged as `59415511`). The `mission` tool is still registered at `src/tools/coreTools.ts:588`, the Ledger side has no concrete `RunExecutor`/`RunQueue`/`EvidencePolicy` implementation (only the type seam in `src/work/runExecutor.ts`), and Task Discipline slices 2-4 of issue #563 remain open. Until these land, Missions still drive execution.

## Scope
This epic tracks the remaining work as child issues:
1. Phase 6 Step 3 — remove `mission` tool registration.
2. Phase 6 Step 4 — MissionStore read-only; port DAG/recovery to the Ledger path.
3. Phase 3 concrete — Ledger-side `RunExecutor`, `RunQueue`, `EvidencePolicy`.
4. Task Discipline control plane — slices 2-4 of issue #563.
5. Operator repair tool for the artifact-lock fail-closed identity error.
6. Large/risky task benchmark for the retirement comparison.

## Acceptance criteria
- [ ] All child issues closed; `grep -rn 'name: "mission"' src/tools/coreTools.ts` returns nothing.
- [ ] `LegacyMissionAdapter` and existing mission state remain readable (no destructive migration).
- [ ] `npm run lint`, `npm run typecheck`, and `npm test` green on `main` after the last child merges.
- [ ] `docs/specs/pi-engineering-missionless-fabric-20261028-v1/PHASE-6-RETIREMENT.md` updated with final status.

## Files touched
- `docs/specs/pi-engineering-missionless-fabric-20261028-v1/PROGRESS.md`

## Files to read first
- `docs/specs/pi-engineering-missionless-fabric-20261028-v1/PHASE-6-RETIREMENT.md`
- `docs/specs/pi-engineering-missionless-fabric-20261028-v1/PROGRESS.md`

## Implementation outline
- Track only; each child issue carries its own implementation outline.
- Merge children one PR at a time per the standing rule (one branch + one PR per phase, no merge without operator OK).

## Tests required
- Epic-level verification is the union of child-issue tests; no epic-specific test.


### Primary smoke test
```sh
grep -rn 'name: "mission"' src/tools/coreTools.ts || echo "mission tool removed"
```

## Dependencies
none
