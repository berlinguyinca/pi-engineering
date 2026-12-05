# Task Discipline control plane: amendment flow, events, OS egress

## Goal
Close Task Discipline slices 2-4 of issue #563: amendment flow, durable control-plane events, and OS-level egress isolation.

## Why
Issue #563 slice 1 (worker contract narrowing) is done. The remaining slices are the durable/queryable half: an operator-approvable amendment path, persistent contract events, and network-layer enforcement. Without them the Task Contract gate cannot be audited after the fact or widened safely.

## Acceptance criteria
- [ ] Denial emits `ScopeExpansionRequested`; approval bumps `policyRevision` in `src/taskDiscipline/contract.ts`.
- [ ] The 5 contract events persist and are queryable per mission with stable ids in `src/taskDiscipline/events.ts`.
- [ ] On Linux the gate binds egress allowlist in `src/taskDiscipline/`; macOS reports `OS isolation: not available`.
- [ ] `docs/operations/task-discipline.md` *Open work* shrinks to only the macOS note.
- [ ] `npm run lint`, `npm run typecheck`, and the task-discipline tests pass.

## Files touched
- `src/taskDiscipline/contract.ts`
- `src/taskDiscipline/events.ts`
- `docs/operations/task-discipline.md`

## Files to read first
- `docs/specs/task-discipline-v1/README.md`
- `docs/operations/task-discipline.md`
- `src/taskDiscipline/contract.ts`

## Implementation outline
- Add `src/taskDiscipline/events.ts` with the 5 event types and a persistent store keyed by mission/task id.
- Extend `contract.ts` amendment path: on denial write `ScopeExpansionRequested`; on approval apply the minimal delta and bump `policyRevision`.
- Wire the Linux sandbox/egress allowlist into the gate's restricted profile; keep macOS reporting unavailability.
- Update the runbook to reflect what is now covered.

## Tests required
- Amendment flow test: denial, request, approval, contract file changed, `policyRevision` bumped.
- Event persistence test: events queryable with stable ids.


### Primary smoke test
```sh
node --test --import ./test/support/isolatedState.ts test/unit/task-discipline-events.test.ts
```

## Dependencies
none
