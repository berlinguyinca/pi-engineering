# ACCEPTANCE: history trimming

Goal: cut the tokens re-sent on every request by eliding OLD bulky history in pi's `context` event, without touching the session file and without breaking provider prefix caching.

| # | Criterion | How verified | Status |
|---|-----------|--------------|--------|
| 1 | `write` tool-call args older than the keep window: `content` replaced by a placeholder naming chars and path; path and other fields intact, args remain valid JSON | `test/unit/history-trim.test.ts` "write: ..." | PASS (unit) |
| 2 | `edit` oldText/newText (top level and `edits[]`) and `codemode` code elided over the arg threshold; small fields and other tools (bash command, read) untouched | unit "edit: ...", "codemode: ..." | PASS (unit) |
| 3 | toolResult text over the threshold keeps head + tail with a middle marker stating the elided char count; errors keep a doubled head; surrogate pairs never split | unit "elideText ...", "toolResult: ..." | PASS (unit) |
| 4 | Never touched: system, user, custom, compaction/branch summaries, images, the keep window (last 8 tool results + their assistant message by default) | unit "images, user, ...", "keep window: ..." | PASS (unit) |
| 5 | Stepped boundary: for a growing conversation, consecutive requests share a byte-identical transformed prefix except at step jumps; the boundary only moves forward; jumps are rare | unit "stepped boundary: ...", "a larger step size ..." | PASS (unit) |
| 6 | Deterministic, idempotent, never mutates input (frozen input) | unit "deterministic and idempotent ..." | PASS (unit) |
| 7 | Configurable via `PI_HISTORY_TRIM_*` env (status/config.ts conventions); disabled -> handler not registered / returns undefined | unit "config: ...", "disabled config ..." | PASS (unit) |
| 8 | Malformed messages never throw | unit "malformed messages never throw" | PASS (unit) |
| 9 | Wired in `extensions/index.ts` (same factory the Host entry runs) and works through Pi's real `ExtensionRunner.emitContext` | `test/integration/history-trim-runner.test.ts` | PASS (integration) |
| 10 | Other `context` handlers (plannerWorker handoff, interactive memory) keep working | existing `test/unit/interactive-memory.test.ts`, `test/integration/everyday-memory.test.ts`, full `npm test` | PASS (full `npm test`: 8628 tests, 0 fail) |
| 11 | Replay script reports per-request chars before/after and boundary steps on real sessions; owner data not committed | `node scripts/history-trim-replay.ts` | PASS (run; numbers in report) |
| D1 | Typecheck | `npm run typecheck` exit 0 | PASS |
| D2 | Lint + full tests | `npm run lint`, `npm test` exit 0 after last change | PASS (lint exit 0; `npm test` 8628 tests, 8609 pass, 0 fail, 19 skipped, exit 0, pytest venv on PATH) |
| D3 | CI green | Not applicable until the owner pushes; nothing is pushed | OPEN (owner pushes) |

## Invariants

- The session file and pi's stored messages are never modified; only the per-request copy.
- Transformation is a pure function of the messages and config (no clock, no state), so it is identical across requests and restarts.
- The tool name and target path of every elided call remain visible to the model.
- Handler never throws; any failure returns `undefined` (request unchanged).
- No owner session data is committed.

## Out of scope

- Eliding assistant text/thinking, user messages, images, or tools other than write/edit/codemode args and tool-result text.
- Summarising (as opposed to eliding) old history; compaction itself.
- Per-model tuning and any provider cache-control markers.
- Pushing, PR, CI.
