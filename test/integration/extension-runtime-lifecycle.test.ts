import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import extension from "../../extensions/index.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";

const execFileAsync = promisify(execFile);
type Command = { handler: (args: string, ctx: unknown) => Promise<void> | void };
type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

type Tool = {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: { cwd: string },
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown> }>;
};

function loadHarness(): {
  commands: Map<string, Command>;
  handlers: Map<string, Handler[]>;
  tools: Map<string, Tool>;
} {
  const commands = new Map<string, Command>();
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Tool>();
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, options: Command) => commands.set(name, options),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerEntryRenderer: () => {},
    setModel: async () => false,
    events: { on: () => {}, emit: () => {} },
  };
  (extension as unknown as (api: unknown) => void)(pi);
  return { commands, handlers, tools };
}

function commandContext(
  cwd: string,
  uiOverrides: Record<string, unknown> = {},
  ctxOverrides: Record<string, unknown> = {},
) {
  const notices: Array<{ text: string; level: string }> = [];
  return {
    notices,
    ctx: {
      cwd,
      mode: "tui",
      signal: undefined,
      model: undefined,
      modelRegistry: undefined,
      getContextUsage: () => undefined,
      isIdle: () => true,
      ui: {
        notify: (text: string, level: string) => notices.push({ text, level }),
        custom: () => ({ close: () => {} }),
        setFooter: () => {},
        onTerminalInput: () => () => {},
        ...uiOverrides,
      },
      ...ctxOverrides,
    },
  };
}

test("session shutdown surfaces close failures and retains the cached runtime for retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-extension-shutdown-retry-"));
  const originalClose = EngineeringRuntime.prototype.close;
  let failClose = true;
  try {
    EngineeringRuntime.prototype.close = async function () {
      if (failClose) {
        failClose = false;
        throw new Error("injected cached runtime close failure");
      }
      return originalClose.call(this);
    };
    const { commands, handlers } = loadHarness();
    const { ctx, notices } = commandContext(root);
    for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);

    await assert.rejects(async () => {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    }, /cached runtime close failure/i);

    await commands.get("work")!.handler("", ctx);
    assert.match(notices.at(-1)?.text ?? "", /No tracked work yet/, "failed close must retain usable cache ownership");
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  } finally {
    EngineeringRuntime.prototype.close = originalClose;
    await rm(root, { recursive: true, force: true });
  }
});

test("an open superseded by session shutdown cannot repopulate the cache and the next command reopens", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-extension-shutdown-open-race-"));
  const originalOpen = EngineeringRuntime.open;
  let entered!: () => void;
  let release!: () => void;
  const openEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const openGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let delayFirst = true;
  try {
    EngineeringRuntime.open = async (options) => {
      if (delayFirst) {
        delayFirst = false;
        entered();
        await openGate;
      }
      return originalOpen.call(EngineeringRuntime, options);
    };
    const { commands, handlers } = loadHarness();
    const firstContext = commandContext(root);
    const openingCommand = commands.get("work")!.handler("", firstContext.ctx);
    await openEntered;
    const shutdown = (async () => {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, firstContext.ctx);
    })();
    release();

    await assert.rejects(Promise.resolve(openingCommand), /superseded by session shutdown/i);
    await shutdown;

    const nextContext = commandContext(root);
    await commands.get("work")!.handler("", nextContext.ctx);
    assert.match(nextContext.notices.at(-1)?.text ?? "", /No tracked work yet/);
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, nextContext.ctx);
  } finally {
    EngineeringRuntime.open = originalOpen;
    release();
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent first requests for one repository share a single runtime open, and shutdown closes it", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-extension-single-open-"));
  const originalOpen = EngineeringRuntime.open;
  const opened: EngineeringRuntime[] = [];
  let calls = 0;
  try {
    EngineeringRuntime.open = async (options) => {
      calls++;
      const runtime = await originalOpen.call(EngineeringRuntime, options);
      opened.push(runtime);
      return runtime;
    };
    const { commands, handlers } = loadHarness();
    const first = commandContext(root);
    const second = commandContext(root);
    // Two callers race to the cold cache (at session start the panel and a session-control request do exactly this).
    await Promise.all([commands.get("work")!.handler("", first.ctx), commands.get("work")!.handler("", second.ctx)]);
    assert.equal(calls, 1, "the second caller must join the open already in flight, not start a duplicate runtime");
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, first.ctx);
    assert.equal(opened.length, 1);
  } finally {
    EngineeringRuntime.open = originalOpen;
    await rm(root, { recursive: true, force: true });
  }
});
