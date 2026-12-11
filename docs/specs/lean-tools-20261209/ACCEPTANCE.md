# Acceptance: lean default tool set (feat/lean-tools)

Goal: cut the fixed per-request declaration cost of this extension's model tools without losing
any capability, and stop the ledger_claim re-submit loop.

| # | Criterion | How verified | Status |
|---|-----------|--------------|--------|
| 1 | Default (PI_ENGINEERING_TOOLS unset or `lean`): only `ledger_claim` and `ledger_evidence` are declared to the model; the other six tools stay registered (visible in getAllTools) but inactive | test/unit/lean-tools.test.ts against a recording pi fake and the real `applyToolProfile` | PASS: test/integration/extension-lean-tools.test.ts (real extension, recording pi fake) + unit |
| 2 | `ledger_evidence` is kept active because ledger_claim's count-citation rule needs an EVID id/artifact URI that only ledger_evidence can create | code read (coreTools countGuard) + test asserting both are active together | PASS: ledger_claim count refusal needs EVID-/artifact:// that only ledger_evidence mints; both active (lean-tools.test.ts) |
| 3 | Inactive tools are reachable from codemode / tool_search: registered with exposure `deferred` (pi 1.8.0 agent-session.js callable set) | pi source citation + test that deferred tools carry `exposure: "deferred"`, `defaultActive: false` | PASS: pi 1.8.0 dist/core/agent-session.js ~L1239-1245 callable = codemode/deferred or active direct; docs/extensions.md L1955; tests assert deferred |
| 4 | `PI_ENGINEERING_TOOLS=all` restores today's behavior (all direct, all active); unknown value falls back to lean | unit test of resolveToolProfile + applyToolProfile | PASS: lean-tools.test.ts + extension-lean-tools.test.ts |
| 5 | `/engineering-tools [lean\|all\|status]` toggles the session via setActiveTools; touches only this extension's tools | unit test with fake pi holding foreign tools; foreign names unchanged | PASS: extension-lean-tools.test.ts, lean-tools.test.ts (foreign tools unchanged) |
| 6 | All existing slash commands still registered (REQUIRED_COMMANDS etc.) | existing tests + new assertion | PASS: extension-lean-tools.test.ts + existing suite |
| 7 | Worker sessions still get all core tools (buildCoreTools unchanged in set) | existing worker tests pass | PASS: buildCoreTools untouched in set/order; worker tests in full run |
| 8 | Every tool description is shortened; a length budget test pins total active and per-tool size | test/unit/tool-description-budget.test.ts | PASS: tool-description-budget.test.ts; default set 1643 -> 383 tokens |
| 9 | ledger_claim success text is unambiguous ("recorded; do not call again") and no longer ends with failure-sounding wording | unit test on exact result | PASS: ledger-claim-loop.test.ts |
| 10 | Re-submitting an identical claim returns an idempotent "already recorded as <id>" result; the tool-call guard block quotes the previous result | replay test of the sequence | PASS: ledger-claim-loop.test.ts replay |
| 11 | Measured before/after declaration size reported | scratch measure script, 3.9 chars/token | PASS: before 6406 chars (1643 tok), after all-8 4075 (1045 tok), default active 1492 chars (383 tok) |
| D1 | `npm run typecheck` exits 0 after last change | command | PASS (exit 0) |
| D2 | `npm run lint` and full `npm test` exit 0 after last change | command | PASS: lint exit 0; npm test 8636 tests, 8617 pass, 0 fail, 19 skipped, exit 0 |
| D3 | CI green | not applicable: owner pushes; not run | n/a |

## Invariants
- Never deactivate pi's own tools or other extensions' tools.
- No stubs/mocks of code under test.
- Enforcement in code (count refusal) is unchanged.
- No push, no PR.

## Out of scope
- Rewriting the vendored subagent engine beyond its description.
- Changing worker tool allowlists.
- The `mission` model tool: already retired in this repo (MEF Phase 6); nothing to shrink.
