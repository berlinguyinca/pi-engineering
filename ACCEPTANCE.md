# Acceptance contract - context meter, token-burn breakdown and cache rate in the pi footer
Source: owner request 2026-12-09 ("progressbar in the middle of the status bar ... context in percent and what wastes how much ... as well as a cache rate so we can optimize for this. This should be a new part of the pi-engineering extension")
Owner: berlinguyinca
Target: repo berlinguyinca/pi-engineering, branch feat/context-meter, PR to main. No deploy (installed by herdr-engineering release flow).
Reference to match: the existing harness footer (src/status/footer.ts, layout.ts) and the offline analysis of ~/.pi/agent/sessions done on 2026-12-09
(5.5k fixed prompt: extension tools ~1.7k, AGENTS.md ~1k, skills ~0.7k; 34.4M input tokens over 578 requests; cacheRead 0).

## Criteria
| # | Criterion | How it is verified | Status |
|---|---|---|---|
| A1 | The footer shows a context progress bar with percent, used/window tokens, in the MIDDLE of the main status line (left: dir/branch, right: model etc.) | unit test on renderStatus: meter column is centered (±1) at widths 120/160; screenshot-equivalent text dump of the rendered footer in the PR | done: test/unit/context-meter-layout.test.ts (centered ±1 at 120/160/200); dump in report |
| A2 | The bar fills proportionally (0%, 50%, 100%, >100% clamped) and flags pressure at the existing CONTEXT_PRESSURE_RATIO | unit tests with known-answer fill counts | done: context-meter-layout.test.ts bar fill 0/50/100/>100 + pressure `!` at CONTEXT_PRESSURE_RATIO |
| A3 | Footer shows the prompt-cache hit rate: last request and session, computed as cacheRead/(input+cacheRead+cacheWrite) from assistant usage (pi's `input` already excludes cached tokens) | known-answer unit test from real usage objects (incl. one with cacheRead 0 and one with 75% hits); shows "cache –" when no request has been made yet | done: context-composition.test.ts (0%, 75%, cacheWrite case, none) + layout "cache –"; footer shows last (avg session) |
| A4 | Footer names the biggest token consumers in the current context (top 2-3 categories with %) | unit test on the breakdown → footer text | done: context-composition.test.ts A4 + layout top test |
| A5 | Breakdown categories: system prompt per section (preamble/rules/docs/project_context/skills/mcp_servers/...), each tool declaration by name, and history: user, assistant text, thinking, tool-call arguments per tool (e.g. write args), tool results per tool, compaction/branch summaries, custom messages | unit test feeding a real session fixture (sanitized excerpt of a ~/.pi/agent/sessions file) reproduces the per-category numbers of the offline analysis within 2% | done: exact per-category chars on sanitized real-session fixture (test/fixtures/session-composition.jsonl); expected values from independent python |
| A6 | Token counts are calibrated against the provider-reported prompt size (input+cacheRead+cacheWrite of the response to that request); before the first response they are char estimates and marked `~` | unit test: calibrated numbers sum to the reported prompt tokens | done: calibrated sum == reported (1e-6); `~` estimate before response |
| A7 | Session-cumulative burn: tokens re-sent per category summed over all requests, plus count of declared tools never called this session and their per-request cost | known-answer unit test over the session fixture (578-turn style aggregate on a small fixture) | done: rebuildLedger over fixture: burn total, unused tools + per-request cost |
| A8 | `/context` prints the full table (current context by category, session burn by category, cache rate last/session, unused tools) | integration test invoking the command handler with a real SessionManager-backed session; output captured in PR | done: test/integration/context-meter-wiring.test.ts (real extension, /context output asserted) |
| A9 | Live wiring: composition observed from `context_with_system` (observe-only, never changes messages), usage from `message_end`/`agent_settled`; works after compaction and model switch | integration test with a real pi session (no mocks of pi internals beyond the repo's existing test harness) asserting messages are unchanged and the footer updates | done: same test + real Pi ExtensionRunner.emitContext returns messages unchanged |
| A10 | Render path does no heavy work: breakdown computed once per request, footer render only formats precomputed state; never throws (footer stays up on malformed input) | unit test with malformed messages; code review of render path | done: precomputed meter in HarnessStatusState; render only formats; malformed-input tests |
| A11 | Configurable with the existing env convention: PI_STATUS_BAR_SHOW_CONTEXT (meter), PI_STATUS_BAR_SHOW_CACHE, PI_STATUS_BAR_SHOW_CONTEXT_TOP | config unit test | done: config tests (PI_STATUS_BAR_SHOW_CONTEXT/CACHE/CONTEXT_TOP) |
| A12 | Running pi with the branch build shows the meter in a real terminal session against qwen4 | run pi in tmux/herdr pane with the worktree as package, capture-pane text of the footer after one turn, attached to PR | verified: pi 1.8.0 with this worktree as package, driven in a pty (no tmux on bigmac) against metabolomics/qwen4; after one turn footer read `▕█░░░░░░░░░▏ 6% 8k/131k  cache 0%  top: tools 40% · skills 27%` (width 120, centered) and `/context` printed all four tables; screen dump in PR |
| D1 | It compiles | `npm run typecheck` exit 0 after the last change | verified: `npm run typecheck` exit 0 after last change |
| D2 | All local tests pass | `npm run lint` and `npm test` (latest run, after last change) 0 failures | verified: `npm run lint` clean; `npm test` after last change: 8646 tests, 8627 pass, 0 fail, 19 skipped (pytest on PATH from a venv) |
| D3 | CI is green | Woodpecker ci.yaml on the PR's last commit | open |

## Invariants
- Never commit to main; branch -> PR -> review -> CI green. Never force-push.
- Real dependencies in tests; no mocks, stubs or fakes of the code under test. Use the repo's existing pi test harness/fixtures.
- Never change existing test expectations just to make them pass; update only where layout intentionally changed, and say so in the PR.
- FooterController stays the single owner of setFooter (src/status/footer.ts header comment).
- Footer render never spawns git/network/expensive work; never throws into pi's render loop.
- Keep model context small: this feature adds nothing to the model's prompt (no tool, no system-prompt text).
- Never guess pi interfaces: take them from @earendil-works/pi-coding-agent docs/source (docs/extensions.md, session-format.md).

## Out of scope
- Actually trimming tools/AGENTS.md/skills (separate change); this delivers the measurement.
- Provider-side prompt caching configuration on llm.metabolomics.us.
