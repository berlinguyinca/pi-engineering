# Vendored: subagent engine

## Upstream

- **Package:** `@earendil-works/pi-coding-agent`
- **Version (pinned):** `1.8.0` (refreshed 2026-12-07 from
  `1.3.0+diagnostics.795f90e25068`)
- **Path:** `examples/extensions/subagent/` (`index.ts`, `agents.ts`)
- **License:** MIT (caveat emptor: examples carry the package license; see
  `extensions/split-view/VENDORED.md` for this repo's vendoring policy)
- **Upstream SHA256 (at pin):**
  - `index.ts` → `sha256:530aeb84f0d5de60716c50b267bbe53a3b28824fab9534964f339b19b74ecfa0`
  - `agents.ts` → `sha256:cc85ecd33b89aa575bea3d2a9a9da7654a6305da4de02e5041aa5342a1de29b4`
    (unchanged from the 1.3.0 pin — byte-identical across both releases)

## Vendoring approach

The upstream example is a standalone extension entry point
(`export default function (pi: ExtensionAPI)`). pi-engineering needs the same
engine behind a **core tool** registered through
`buildCoreTools`/`registerToolsTolerant` (one runtime per session; collision
with an operator-installed copy of the example must skip with a notice, not
fail session load). So `index.ts` is vendored as `engine.ts` behind an
exported factory, and the repo-owned glue lives in `tool.ts`.

- `engine.ts` — upstream `index.ts`, adapted (patch list below)
- `agents.ts` — upstream `agents.ts`, verbatim (only whitespace/format)
- `tool.ts` — repo glue (NOT upstream): built-in agents mapped 1:1 from
  `src/workers/prompts.ts` `ROLE_PROMPTS`, shared gateway admission wiring

Not vendored: upstream `README.md`, `AGENTS.md`, and the optional
`prompts/*.md` workflow presets (they target upstream's prompt-template
install flow, which this runtime does not use).

## Patch list (engine.ts)

Every local patch is marked `P#` in the source with a comment.

- **P1 — child argv `--no-extensions`.** The spawn site appends
  `--no-extensions` so the child `pi` process never loads a second copy of
  this runtime (one-runtime-per-session rule, `docs/usage.md`).
- **P2 — child env `PI_MISSION_DEPTH=1`.** Spawn options set
  `PI_MISSION_DEPTH: "1"` so a child can never take nested mission custody
  (`src/orchestration/missionMode.ts` depth guard) even if child extension
  loading were re-enabled in future.
- **P3 — shared admission.** `runSingleAgent` acquires a slot from an
  injected `SubagentAdmissionSource` (in production, the shared
  `AdmissionController` from `src/gateway/config.ts`) before spawning and
  releases it in `finally` when the child is reaped. A subagent fan-out
  cannot stampede a busy InferWeave node.
- **P4 — `subagents:tool_call` events.** `tool_execution_start` events
  parsed from the child's JSON-mode stdout are re-emitted on the pi event bus
  as `subagents:tool_call` `{ toolName, input, agent, toolCallId }`, feeding
  the herdr InspectorFeed subagent lane (`src/runtime/herdr/InspectorFeed.ts`).
- **P5 — bounded chain handoff.** `{previous}` substitution moved into the
  exported pure function `applyChainPrevious`, which caps the inserted output
  at `PER_TASK_OUTPUT_CAP` (50 KB) — INV-001 bounded context. Upstream capped
  only the model-visible parallel output, not the chain handoff.
- **P6 — injectable invocation.** `deps.invocation` overrides
  `getPiInvocation` for deterministic tests (a real executable fixture
  replaces the child `pi` binary; no mocks).
- **P7 — factory entry point.** `export default function (pi)` +
  `pi.registerTool(...)` is replaced by
  `export function createSubagentTool(deps): ToolDefinition` using
  `defineTool`. Built-in agents (`deps.builtinAgents`) merge at the LOWEST
  priority; user/project definitions from discovery always win (the merge is
  applied both at the execute level and inside `resolveAgent`, which
  re-discovers per task). Upstream 1.8.0 registers a `pi.on("tool_result")`
  hook in its entry that maps `details.isError` onto the runtime error state;
  the factory has no `pi`, so the hook lives in `extensions/index.ts` next to
  the other tool-event handlers.
- **P9 — abort escalation fix (REMOVED at the 1.8.0 refresh).** Upstream 1.3.0
  guarded the post-SIGTERM SIGKILL with `proc.killed`, which Node sets to
  `true` as soon as the first `kill()` succeeds. Upstream 1.8.0 reworked abort
  handling to `closed`/`exited` flags plus `exitCode`/`signalCode` checks —
  equivalent to this patch — so the local patch is gone with the refresh.
- **P8 — `formatReadLineRange` shim (REMOVED at the 1.8.0 refresh).** pi 1.8.0
  exports `formatReadLineRange` from the package root; the local equivalent is
  deleted and the import restored.
- **P10 — child-unresolvable models.** The child runs with
  `--no-extensions`, so providers this runtime registers in code (e.g.
  `inferweave`) do not exist there; forwarding the parent's
  `--model <provider>/<id>` made the child exit model-not-found and every
  built-in agent fail whenever the parent selected such a model. The
  `--model` flag is now gated by `deps.modelAvailableToChild`; the glue
  passes a predicate over the inferweave registration name and the child
  falls back to its own default model. *Upstream disposition (2026-12-05): reported as
  earendil-works/pi#12856* — unconditional `--model` forwarding is still present on
  main, and the `-e builtin:<provider>` workaround from #12590 does not reach
  providers registered in code.
- **P11 — abortable admission queueing.** `AdmissionController.acquire`
  only observes the signal while cooling down; its slot queue
  (`waitForSlot`) resolves solely on another holder's `release()`, so a
  queued subagent could not be interrupted for minutes under load. The
  acquire is now raced against the abort signal (interrupting while queued
  returns at once), and a slot that arrives after abandonment is released —
  never leaked. *Upstream disposition (2026-12-05): not applicable* — the slot
  queue belongs to this repo's `AdmissionController` (P3); upstream has no
  equivalent, so there is nothing to upstream.

Type-level adaptations only (no behavior change): `noUncheckedIndexedAccess`
non-null assertions on provably-in-range indexed reads, a content-part type
narrow in `getFinalOutput`, biome formatting (tabs → repo 2-space style).
Several internals were exported for unit tests (`applyChainPrevious`,
`truncateParallelOutput`, `getFinalOutput`, `MAX_PARALLEL_TASKS`,
`PER_TASK_OUTPUT_CAP`).

## Security review

- **Command injection:** child is spawned with `shell: false` and an argv
  array; the task text is passed as a single argv element, never through a
  shell. No change from upstream.
- **Context exfiltration:** child runs with the parent's environment plus
  `PI_MISSION_DEPTH=1`. Upstream behavior retained (the child is a real pi
  agent by design); the depth marker prevents mission-custody escalation.
- **Resource bounds:** parallel tasks capped at 8, concurrency 4, per-task
  model-visible output capped at 50 KB (upstream), chain handoff capped at
  50 KB (P5), admission slots bound total gateway concurrency (P3), and an
  abandoned queued acquire can never leak a slot (P11).
- **Prompt files:** upstream writes the agent system prompt to a temp file
  via `withFileMutationQueue` and unlinks it in `finally` (upstream
  behavior, unchanged).
- **Nested runtime:** P1+P2 together close both the extension-loading and
  mission-custody paths for nesting.

## Refresh procedure

1. Diff upstream `index.ts`/`agents.ts` at the new pin against `engine.ts`
   (strip the `P#`-marked hunks) and `agents.ts`.
2. Re-apply the `P#` patches; re-run the sha256 check above against the new
   pin and update this file.
3. `npm run typecheck && npx biome check extensions/subagent &&
   node --test test/unit/subagent-extension.test.ts`.

## Refresh record (2026-12-07)

The refresh ran on branch `chore/vendored-refresh-1.8.0`: a three-way merge
(`git merge-file --diff3`) of the vendored engine against the 1.3.0 and 1.8.0
upstream sources (both sides normalized to the repo's biome style first, so
conflicts carried only real deltas). Adopted from upstream: per-result
`status`/`terminationSignal` with `createUnstartedResult`, `resolveAgent` per
task/step, trusted project-agents dir confirmation, `truncateModelOutput` on
model-visible output, pending/running parallel placeholders, and the
`tool_result` error hook (in `extensions/index.ts`, see P7). Dropped: P8, P9.
Kept: P1–P7, P10, P11. One engine-side robustness guard added beyond upstream:
assistant `usage` fields are read defensively (`usage.cost?.total ?? 0`) so a
malformed child stdout line cannot kill the stream parser. The abort contract
changed with upstream: an aborted child now resolves with a `status: "aborted"`
failed result instead of rejecting the tool call; the unit test was updated to
assert the new shape.

## Refresh blockers (measured 2026-12-05)

A refresh to npm `latest` (`1.8.0`; upstream example now lives at
`packages/coding-agent/examples/extensions/subagent/`) was scoped and found
blocked by two dependencies that are operator decisions, not code changes.
Blocker 1 was resolved on 2026-12-06; blocker 2 remains:

1. **Host runtime — resolved 2026-12-06.** The host pi was upgraded in place
   (`pi update`: 1.3.0 → 1.8.0, managed-install release layout). The updater
   removed the previous `1.3.0+diagnostics.795f90e25068` release directory,
   so the custom instrumented build is no longer on disk and the releases
   layout offers no downgrade to it. The pin survives that: the pinned files
   are byte-identical to stock npm 1.3.0 (sha256 re-verified 2026-12-06
   against `releases/1.3.0`), so the pin above stays verifiable against the
   retained 1.3.0 release or the npm tarball. Post-upgrade smokes were green:
   a bare `pi -p` round-trip and a repo session whose pi-engineering runtime
   loads against the new host (`runtime ready`, rc=0). The 1.8.0-era example
   can now be evaluated against a matching runtime.
2. **Repo-wide devDep migration — done 2026-12-06 on branch
   `chore/pi-1.8.0-devdep-migration`.** The four `@earendil-works/pi-*`
   devDep pins moved 0.87.1 → 1.8.0 (full suite 8556 tests, 0 failures).
   The migration needed: `BeforeAgentStartEvent` union narrowing (the
   `prompt` field lives on the user variant only) at three call sites;
   `tool.execute` context typed `ExtensionToolContext`; the `typebox` pin
   aligned to 1.3.27 (the version nested under pi 1.8.0) because repo schemas
   are still built with plain typebox while pi-schema carries a separate
   brand; and two runtime-shape fixes the migration surfaced: `resizeImage`
   now prefers JPEG when it is smaller than PNG (lossless downscale contract
   restored by a box-filter PNG re-encoder, `src/vision/losslessResize.ts`,
   with the launcher package-link fallback for packages the pi tree does not
   carry), and timeout error texts now carry the appended abort cause (the
   empty-failure matcher accepts that shape). The vendored-copy refresh that
   this blocker was waiting on ran 2026-12-07 — see "Refresh record" above.

Measured delta (pin → upstream main, 2026-12-05): `index.ts` 568 changed
lines (new failure summary/evidence helpers, `truncateModelOutput`,
`resolveAgent`, trusted project-agents dir, abort handling reworked to
`closed`/`exited` tracking — equivalent to P9); `agents.ts` byte-identical.
The 1.8.0 example imports `formatReadLineRange` (still absent from the
0.87.1 devDep — P8 stays), `truncateHead`, `DEFAULT_MAX_BYTES`/`DEFAULT_MAX_LINES`,
`JsonAgentSessionEvent` (present in 0.87.1).

Pin integrity re-verified 2026-12-05 against the then-installed
`1.3.0+diagnostics.795f90e25068` release, and again 2026-12-06 against the
retained stock `releases/1.3.0` directory after the host upgrade removed the
diagnostics release: both sha256 values match byte-for-byte, so the
diagnostics build never touched these two files.

Patch status after the 1.8.0 refresh: P1–P7 and P10–P11 still required
(P10 unfixed upstream — earendil-works/pi#12856; P11 repo-specific);
P8 and P9 removed by the refresh (upstream exports `formatReadLineRange`
and reworked abort handling equivalently).