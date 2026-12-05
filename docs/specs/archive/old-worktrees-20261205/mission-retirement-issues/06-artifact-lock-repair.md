# Operator repair tool for artifact-lock identity fail-closed error

## Goal
Add an operator-facing repair command that resolves the `artifact lock root identity changed` error without weakening the integrity check.

## Why
When a lock directory is substituted or its domain token is lost, `src/artifacts/lockDomain.ts:145-159` throws `artifact lock root identity changed` and refuses all artifact operations. There is no sanctioned recovery; operators manually inspect and clear state, risking corruption. A verified repair command makes recovery auditable and repeatable. The fail-closed error stays a security feature.

## Acceptance criteria
- [ ] A CLI subcommand `pi artifacts repair-lock <path>` exists and requires an explicit `--confirm` flag.
- [ ] The command verifies the lock directory inode/domain token against a trusted source before clearing.
- [ ] If verification fails the command refuses and leaves the lock record in `src/artifacts/lockDomain.ts` unchanged.
- [ ] The fail-closed throws in `src/artifacts/lockDomain.ts` are unchanged (no loosening).
- [ ] `npm run lint`, `npm run typecheck`, and the repair-lock test pass.

## Files touched
- `src/artifacts/lockDomain.ts`
- `src/cli/artifacts.ts`
- `test/unit/artifact-lock-repair.test.ts`

## Files to read first
- `src/artifacts/lockDomain.ts`
- `src/cli/` (existing CLI entry points)

## Implementation outline
- Add `repairLock(path, confirm)` in `src/artifacts/lockDomain.ts` that re-attests the domain token from a trusted source, then rewrites the lock record only if attestation succeeds.
- Wire a CLI subcommand in `src/cli/artifacts.ts` calling it with `--confirm` required.
- Keep the throw sites intact; the repair path is additive.
- Test: substitute a lock directory, run repair with attestation success (record cleared) and failure (refused, state unchanged).

## Tests required
- `test/unit/artifact-lock-repair.test.ts`: successful repair clears record; failed attestation refuses and leaves state untouched.


### Primary smoke test
```sh
node --test --import ./test/support/isolatedState.ts test/unit/artifact-lock-repair.test.ts
```

## Dependencies
none
