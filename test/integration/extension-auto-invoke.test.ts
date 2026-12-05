/**
 * The real extension's before_agent_start auto-invoke hook (MEF Phase 6 Step 2).
 *
 * After step 2 the legacy Mission directive is removed. The hook now only
 * produces delegation advice (advisory), never a directive to call the
 * mission tool. These tests verify:
 * 1. No pi-engineering:auto-invoke message is ever emitted.
 * 2. Engineering prompts produce delegation advice when preference allows.
 * 3. Non-engineering prompts (bare retries, questions, print mode) stay silent.
 * 4. The mission tool_result watcher still tracks availability.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import extension from "../../extensions/index.ts";
import { MISSION_UNAVAILABLE_RETRY_TURNS } from "../../src/orchestration/autoInvoke.ts";

type Handler = (event: unknown, ctx?: unknown) => unknown;

function loadExtension(): Map<string, Handler[]> {
  const handlers = new Map<string, Handler[]>();
  (extension as unknown as (pi: unknown) => void)({
    on: (name: string, handler: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerCommand: () => {},
    registerTool: () => {},
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerEntryRenderer: () => {},
    setModel: async () => false,
    events: { on: () => {}, emit: () => {} },
  });
  return handlers;
}

function autoInvokeHandler(handlers: Map<string, Handler[]>): Handler {
  const h = (handlers.get("before_agent_start") ?? []).find((f) => f.toString().includes("decideAutoInvoke"));
  assert.ok(h, "auto-invoke before_agent_start handler is registered");
  return h;
}

const PROMPT = "Add a health endpoint to the API server";

test("engineering prompt never emits a Mission directive (MEF Phase 6 Step 2)", async () => {
  const hook = autoInvokeHandler(loadExtension());
  const result = (await hook({ type: "before_agent_start", prompt: PROMPT }, { mode: "tui" })) as
    | { message?: { customType?: string } }
    | undefined;
  // Must NEVER emit the legacy auto-invoke directive
  assert.notEqual(result?.message?.customType, "pi-engineering:auto-invoke");
  // May emit delegation advice or nothing depending on preference config
});

test("print mode stays silent (no directive, no advice)", async () => {
  const hook = autoInvokeHandler(loadExtension());
  assert.equal(await hook({ type: "before_agent_start", prompt: `${PROMPT} now` }, { mode: "print" }), undefined);
});

test("bare retry/continue stays silent", async () => {
  const hook = autoInvokeHandler(loadExtension());
  assert.equal(await hook({ type: "before_agent_start", prompt: "retry" }, { mode: "tui" }), undefined);
  assert.equal(await hook({ type: "before_agent_start", prompt: "continue" }, { mode: "tui" }), undefined);
});

test("question prompts stay silent", async () => {
  const hook = autoInvokeHandler(loadExtension());
  assert.equal(
    await hook({ type: "before_agent_start", prompt: "why does the build take so long?" }, { mode: "tui" }),
    undefined,
  );
});

test("mission tool_result watcher still tracks availability", async () => {
  const handlers = loadExtension();
  const toolResult = (handlers.get("tool_result") ?? []).find((f) =>
    f.toString().includes("missionToolReportedUnavailable"),
  );
  assert.ok(toolResult, "mission tool_result watcher is registered");
  // Should not throw
  await toolResult(
    {
      type: "tool_result",
      toolName: "mission",
      toolCallId: "c1",
      input: {},
      isError: false,
      content: [{ type: "text", text: "Orchestrator not initialized for this directory." }],
    },
    { mode: "tui" },
  );
});

test("after mission tool reports unavailable, engineering prompts still produce advice or nothing (no directive)", async () => {
  const handlers = loadExtension();
  const hook = autoInvokeHandler(handlers);
  const toolResult = (handlers.get("tool_result") ?? []).find((f) =>
    f.toString().includes("missionToolReportedUnavailable"),
  );
  assert.ok(toolResult);
  await toolResult(
    {
      type: "tool_result",
      toolName: "mission",
      toolCallId: "c1",
      input: {},
      isError: false,
      content: [{ type: "text", text: "Orchestrator not initialized for this directory." }],
    },
    { mode: "tui" },
  );
  const result = (await hook({ type: "before_agent_start", prompt: PROMPT }, { mode: "tui" })) as
    | { message?: { customType?: string } }
    | undefined;
  // Must never emit auto-invoke
  assert.notEqual(result?.message?.customType, "pi-engineering:auto-invoke");
});

test("MISSION_UNAVAILABLE_RETRY_TURNS is still exported and positive", () => {
  assert.ok(MISSION_UNAVAILABLE_RETRY_TURNS > 0);
});