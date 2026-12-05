# Phase 3 concrete: Ledger-side RunExecutor, RunQueue, EvidencePolicy

## Goal
Implement the `RunExecutor`, `RunQueue`, and `EvidencePolicy` interfaces from `src/work/runExecutor.ts` against the Ledger.

## Why
Phase 3 shipped the type-only seam (`src/work/runExecutor.ts`, 203 lines) and run events + completion policy. The `ExecutionBroker` still couples execution to `missionId`. A Ledger-side implementation satisfies the same contract without a Mission, which is what lets Step 3 remove the `mission` tool and Step 4 freeze `MissionStore`.

## Acceptance criteria
- [ ] `LedgerRunExecutor` in `src/work/ledgerRunExecutor.ts` implements `RunExecutor` and records lifecycle events.
- [ ] A `LedgerRunQueue` implements `RunQueue` and enqueues/dequeues runs from Ledger state, not `MissionStore`.
- [ ] An `EvidencePolicyGate` implements `EvidencePolicy` and refuses completion when required evidence is absent.
- [ ] Unit tests in `test/unit/work-run-executor.test.ts` construct runs without any Mission object.
- [ ] `npm run lint`, `npm run typecheck`, and `test/unit/work-run-executor.test.ts` pass.

## Files touched
- `src/work/runExecutor.ts`
- `src/work/ledgerRunExecutor.ts`
- `test/unit/work-run-executor.test.ts`

## Files to read first
- `src/work/runExecutor.ts`
- `src/ledger/Ledger.ts`
- `src/work/ledgerProjection.ts`

## Implementation outline
- Add `src/work/ledgerRunExecutor.ts` exporting `LedgerRunExecutor`, `LedgerRunQueue`, `EvidencePolicyGate`.
- `LedgerRunExecutor.execute(request)` dispatches via the existing backend kinds and writes `agent.*` events through `Ledger`.
- `LedgerRunQueue` persists pending runs in Ledger state and drains them in order; no `missionId` field in new code.
- `EvidencePolicyGate.evaluate(outcome)` checks the completion policy consistent with `execution.strict_completion`.
- Extend `test/unit/work-run-executor.test.ts` with Mission-free construction cases.

## Tests required
- `test/unit/work-run-executor.test.ts`: executor records events; queue drains; policy gate refuses on missing evidence.


### Primary smoke test
```sh
node --test --import ./test/support/isolatedState.ts test/unit/work-run-executor.test.ts
```

## Dependencies
none
