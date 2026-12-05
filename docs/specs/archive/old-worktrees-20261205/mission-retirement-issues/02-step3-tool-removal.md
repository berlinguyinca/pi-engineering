# Phase 6 Step 3: remove `mission` tool registration

## Goal
Remove the `mission` tool registration from `src/tools/coreTools.ts` while keeping the `/mission` slash command and read paths intact.

## Why
Phase 6 Step 2 (PR #747) removed the auto-invoke directive. Step 3 is the next retirement step: the tool itself. `src/tools/coreTools.ts:588` still registers `name: "mission"` with actions run/status/resume/pause/scope/cancel/clear_pin. Removing it forces execution through the Ledger path and is required before retirement.

## Acceptance criteria
- [ ] `grep -rn 'name: "mission"' src/tools/coreTools.ts` returns no matches.
- [ ] The `mission` `defineTool` block and exclusive helpers are removed from `src/tools/coreTools.ts`.
- [ ] `src/tools/registration.ts` no longer imports or registers the `mission` tool.
- [ ] `/mission` slash command still resolves; a test asserts the command path is unaffected.
- [ ] `LegacyMissionAdapter` and mission-state read paths are untouched.
- [ ] `npm run lint`, `npm run typecheck`, and the auto-invoke test suite pass.

## Files touched
- `src/tools/coreTools.ts`
- `src/tools/registration.ts`
- `test/unit/orchestration-auto-invoke.test.ts`

## Files to read first
- `docs/specs/pi-engineering-missionless-fabric-20261028-v1/PHASE-6-RETIREMENT.md`
- `src/tools/coreTools.ts` (mission tool block near line 588)
- `src/tools/registration.ts`

## Implementation outline
- Delete the `mission` `defineTool` block from `src/tools/coreTools.ts` and helpers used only by it.
- Remove the registration/import in `src/tools/registration.ts`.
- Keep `servicesFor` and orchestrator wiring if other tools or the `/mission` command use them; else remove dead exports.
- Add a regression test asserting the tool list no longer contains `mission`.

## Tests required
- `test/unit/orchestration-auto-invoke.test.ts`: assert `mission` absent from registered tools.
- Assert the `/mission` slash-command route is independent of the tool.


### Primary smoke test
```sh
grep -rn 'name: "mission"' src/tools/coreTools.ts || echo "mission tool removed"
```

## Dependencies
Depends on issue #750
