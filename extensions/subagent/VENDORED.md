# Vendored: subagent extension

## Upstream

- **Package:** `@earendil-works/pi-coding-agent`
- **Version:** 1.3.0+diagnostics.795f90e25068
- **Path:** `examples/extensions/subagent/`
- **License:** MIT

## Vendoring approach

This extension implements the subagent delegation mechanism described in
`docs/plans/2026-11-22-subagent-integration.md`.

The upstream example provides the core spawn/parse/stream/chain/parallel
engine. This vendored version adds:

1. **Governance integration:** Registration through `buildCoreTools` /
   `registerToolsTolerant` with collision-skip handling
2. **Spawn-site governance:** `--no-extensions` child argv,
   `PI_MISSION_DEPTH=1` environment, shared `AdmissionController`,
   process quarantine visibility
3. **Event emission:** `subagents:tool_call` events for InspectorFeed
   telemetry lane
4. **Default agents:** Mapped from `ROLE_PROMPTS` (scout/planner/reviewer/worker)
5. **Documentation:** Updated `delegationAdvice` TEAM_MESSAGE

## Modifications from upstream

### Phase 1: Registration and collision handling
- Integrated into `src/tools/coreTools.ts` as a core tool
- Collision-tolerant registration through `registerToolsTolerant`
- Skip-notice when tool name already taken (operator-installed upstream example)

### Phase 2: Spawn governance
- Child process argv gains `--no-extensions` flag
- Child environment sets `PI_MISSION_DEPTH=1` (defense in depth against
  nested mission custody)
- Concurrency routed through shared `AdmissionController` from
  `src/gateway/config.ts` for gateway backpressure and InferWeave admission
- Process liveness observable via `sharedProcessQuarantine` from
  `src/workers/processQuarantine.ts`
- Upstream abort-signal propagation preserved as-is

### Phase 3: Event emission
- Tool wrapper emits `subagents:tool_call` events around each child tool
  call (toolName, input, agent) for herdr InspectorFeed subagent lane
- Usage totals contributed to `src/status/state.ts` subagent telemetry schema

### Phase 4: Default agents and wiring
- Default agent definitions mapped 1:1 from `ROLE_PROMPTS` in
  `src/workers/prompts.ts`: scout (read-only), planner, reviewer, worker
- Agent discovery stays upstream's: user-level `~/.pi/agent/agents/*.md`
  always; project-level only with `agentScope: "project" | "both"` and
  upstream trust confirmation
- `delegationAdvice` TEAM_MESSAGE updated to name the `subagent` tool
  now that the mechanism exists

## Security audit

- **Bounded context:** Subagent results capped at 50 KB per task upstream;
  parent transcripts never passed to children — task string is only context
- **No nested runtime:** `--no-extensions` prevents child from loading
  pi-engineering extensions; `PI_MISSION_DEPTH=1` prevents nested mission custody
- **Evidence untouched:** Subagent tool is delegation, not verification;
  nothing it returns can promote a candidate
- **Default scope:** User-only agent scope; project-local agents opt-in only
- **Admission control:** All concurrency routed through shared AdmissionController
  to prevent stampede of busy InferWeave nodes

## Sync procedure

To re-vendor against a new upstream release:

1. Identify the upstream release commit or version
2. Re-diff `examples/extensions/subagent/` against this vendored copy
3. Preserve the documented local patches (phases 1-4 above)
4. Update the version reference above
5. Run all gates: biome lint, tsc typecheck, node --test suites
6. Verify herdr InspectorFeed lane with synthetic `subagents:tool_call` event
7. Document any new upstream changes in this file

**Never silently accept upstream changes.** All local patches must remain
documented in this file and in code comments referencing this VENDORED.md.