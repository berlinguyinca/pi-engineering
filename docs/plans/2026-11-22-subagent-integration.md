# Subagent integration: vendor-and-adapt pi's official subagent extension

Date: 2026-11-22
Status: approved approach (vendor-and-adapt), implementation not started.

## Goal

Give the foreground pi-engineering session a governed delegation mechanism —
specialized subagents with isolated context windows — without reinventing one.
Pi already ships an official subagent extension example; we integrate it.

## Non-goals

- Changing the mission pipeline. Mission tasks keep running through
  `PiWorkerExecutor` (in-process `createAgentSession`) with its full
  governance. Worker-level subagent capability is a deliberate later phase,
  gated by task discipline.
- Supporting project-local agents (`.pi/agents/*.md`) by default. Upstream's
  user-scope-only security default stands; project scope stays opt-in.

## Findings that shape the design

1. The foreground session has no delegation tool today.
   `src/execution/delegation.ts` (Missionless Fabric phase 4) only emits
   advice text for the `team` execution preference: "split independent parts
   across separate agents ... where the harness supports delegation". This
   plan gives that advice a real mechanism.
2. Two consumers already wait for subagent telemetry:
   - `src/runtime/herdr/InspectorFeed.ts` listens for a
     `subagents:tool_call` event (`sub:` call ids, `parent_agent_id: "main"`);
     nothing emits it yet.
   - `src/status/state.ts` carries a "Schema for future subprocess/subagent
     telemetry contribution".
3. Pi ships the mechanism: `@earendil-works/pi-coding-agent`
   `examples/extensions/subagent/` (~1,200 lines, same publisher, MIT). It
   spawns isolated `pi --mode json -p --no-session` subprocesses, discovers
   agents from markdown frontmatter, supports single / parallel (max 8 tasks,
   4 concurrent) / chain modes with `{previous}`, live streaming, per-agent
   usage tracking, abort propagation, and a 50 KB per-task result cap.
4. This repo already has a vendoring precedent and template:
   `extensions/split-view/VENDORED.md` (pinned commit, license, patch list,
   security audit, sync notes).
5. Child-process hazard: a spawned `pi` would load this runtime again
   (package.json `pi.extensions`), violating the one-runtime-per-session rule
   (docs/usage.md) and re-entering mission custody. Workers avoid this by
   loading no extensions (docs/integration/CONTRACT_GAPS.md); the subagent
   spawn must do the same.

## Options considered

| Option | Verdict |
|---|---|
| A. Install the example as-is, third `pi.extensions` entry | Rejected. Bypasses admission control, quarantine, and ledger; child processes load a second runtime copy; emits none of the events InspectorFeed expects; agents do not match our role prompts. |
| B. Vendor the example's mechanism, adapt to pi-engineering governance | **Chosen.** Reuses upstream spawn/parse/stream/chain/parallel engine; we add only the governance wrapper and event emission. |
| C. Build delegation on `PiWorkerExecutor` / the broker `agent` backend | Rejected for this phase. The executor (APS, escalation, worktrees, task discipline) is heavy for lightweight foreground fan-out and missions already cover the governed path. Revisit if subagents ever need write access. |

## Design

### 1. Vendor

Copy upstream `examples/extensions/subagent/` (`index.ts`, `agents.ts`,
sample `agents/*.md`, `prompts/*.md`) into `extensions/subagent/` with a
`VENDORED.md` following the split-view template:

- Upstream: the pi monorepo release this install pins
  (`1.3.0+diagnostics.795f90e25068`), path recorded verbatim.
- License: MIT, copied verbatim.
- Modifications: enumerated below (phase 3-5 patches).
- Sync procedure: re-diff against the next pi release; keep local patches as
  a documented list, never silently.

### 2. Register as a core tool, not an extension entry

Expose one tool (`subagent` — name confirmed against the tool registry at
implementation time) through `buildCoreTools` / `registerToolsTolerant`
(`src/tools/registration.ts`) instead of a `pi.extensions` entry. This keeps:

- the one-runtime-per-session rule and the generation-handover case;
- the tolerant skip notice when a name is already taken — including the case
  where the operator already installed the standalone upstream example in
  `~/.pi/agent/extensions`; the runtime copy must detect the collision and
  skip with a notice rather than fail session load.

### 3. Govern the spawn site

The upstream engine (discovery, argv assembly, JSON-line parsing, streaming
rendering, chain/parallel orchestration, usage accounting, abort) is kept.
Only the `spawn` call site is patched:

- Child argv gains `--no-extensions`, and the child environment sets
  `PI_MISSION_DEPTH=1` (`src/orchestration/missionMode.ts`) as defense in
  depth against nested mission custody.
- Concurrency passes through the shared `AdmissionController`
  (`src/gateway/config.ts`) so subagent inference obeys gateway backpressure
  and InferWeave admission the same way workers do; provider/gateway env is
  inherited by the child.
- Upstream's abort-signal propagation (Ctrl+C kills child processes) is kept
  as-is; child liveness is observable via `sharedProcessQuarantine`
  (`src/workers/processQuarantine.ts`).

### 4. Emit the events consumers already listen for

The tool wrapper emits `subagents:tool_call` (toolName, input, agent) around
each child tool call so the herdr InspectorFeed subagent lane works with zero
consumer changes, and contributes usage totals into the
`src/status/state.ts` subagent telemetry schema.

### 5. Default agents from existing role prompts

Ship default agent definitions mapped 1:1 from `ROLE_PROMPTS`
(`src/workers/prompts.ts`): `scout` (read-only), `planner`, `reviewer`,
`worker`. Agent discovery stays upstream's: user-level
`~/.pi/agent/agents/*.md` always; project-level only with
`agentScope: "project" | "both"` and the upstream trust confirmation.

### 6. Wire the `team` preference

`delegationAdvice` (`src/execution/delegation.ts`) keeps its pure contract;
the TEAM_MESSAGE text is updated to name the `subagent` tool now that the
mechanism exists. No preference creates a Mission or relaxes any gate.

## Invariants preserved

- INV-001 (bounded context): subagent results are capped at 50 KB per task
  upstream; parent transcripts are never passed to children — the task string
  is the only context.
- No nested runtime / no nested mission custody: `--no-extensions` +
  `PI_MISSION_DEPTH=1`.
- Evidence before promotion is untouched: the subagent tool is delegation,
  not verification; nothing it returns can promote a candidate.

## Testing (TDD; no mocks per repo rules)

1. Unit: agent discovery (frontmatter parse, scope resolution, override
   rules) against fixture directories; chain `{previous}` substitution;
   parallel concurrency cap; result truncation at the 50 KB cap; collision
   skip-notice path.
2. Unit: spawn-site governance — argv contains `--no-extensions`, child env
   carries `PI_MISSION_DEPTH=1`, admission acquisition/release around the
   child lifetime (fake pi binary fixture, deterministic).
3. Integration smoke: one real child `pi --mode json` round trip in the
   `scripts/smoke-*` pattern, asserting structured result capture and abort
   propagation.
4. Lint + typecheck + existing suites green; herdr InspectorFeed lane
   exercised by the existing feed tests with a synthetic
   `subagents:tool_call` event.

## Risks and mitigations

- Upstream code is example-quality, not a maintained API → pin +
  VENDORED.md + documented sync path (split-view posture).
- Tool-name collision with an operator-installed copy of the example →
  tolerant registration detects and skips with a notice.
- Child processes bypassing gateway admission → phase 3 routes concurrency
  through the shared AdmissionController; without it a subagent fan-out could
  stampede a busy InferWeave node.
- Project-local agent prompts are repo-controlled and could instruct the
  child to do anything the child's tools allow → default scope stays
  user-only; the trust confirmation upstream implements is retained.

## Phases

1. Vendor + registration + collision handling (no behavior change beyond the
   new tool existing).
2. Spawn governance (`--no-extensions`, depth env, admission, quarantine).
3. Event emission (InspectorFeed lane, status telemetry).
4. Default agents + `team`-preference wiring + docs (`docs/usage.md`).

Each phase lands with red/green evidence on its own branch; phases 3-4 depend
on 1-2.