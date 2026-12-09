/**
 * The context meter through the REAL extension: composition observed from
 * `context_with_system` (observe-only), usage from `message_end`, footer state
 * updated, `/context` printing the tables, and a resumed session rebuilt from
 * its branch. Two layers:
 *
 *  - the extension's own handlers, driven the way the existing wiring tests
 *    do (stub ExtensionAPI capturing registrations, real extension code);
 *  - a REAL Pi ExtensionRunner (src of truth for "returning undefined leaves
 *    the messages unchanged"), loaded with the extension as a factory.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import extension from "../../extensions/index.ts";
import { startPiSession } from "../support/piSession.ts";
import { removeTree } from "../support/removeTree.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

const fixtureEntries = readFileSync(new URL("../fixtures/session-composition.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as { type: string; message?: { role: string } });
const fixtureMessages = fixtureEntries.filter((e) => e.type === "message").map((e) => e.message!);
const lastAssistant = fixtureMessages.map((m) => m.role).lastIndexOf("assistant");

interface Harness {
  handlers: Map<string, Handler[]>;
  commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
  fire(name: string, event: unknown, ctx: unknown): Promise<unknown[]>;
}

function loadExtension(): Harness {
  const handlers = new Map<string, Handler[]>();
  const commands: Harness["commands"] = new Map();
  (extension as unknown as (api: unknown) => void)({
    on: (name: string, handler: Handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
      commands.set(name, options),
    registerTool: () => {},
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerEntryRenderer: () => {},
    registerProvider: () => {},
    setModel: async () => false,
    events: { on: () => {}, emit: () => {} },
  });
  return {
    handlers,
    commands,
    fire: async (name, event, ctx) => {
      const results: unknown[] = [];
      for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
      return results;
    },
  };
}

function sessionCtx(cwd: string, branch: unknown[], notices: string[]) {
  let footerFactory: ((tui: unknown, theme: unknown, data: unknown) => { render: (w: number) => string[] }) | undefined;
  return {
    get footer() {
      return footerFactory?.(
        { requestRender: () => {} },
        { fg: (_c: string, t: string) => t },
        { getExtensionStatuses: () => new Map(), onBranchChange: () => () => {} },
      );
    },
    ctx: {
      cwd,
      hasUI: false,
      model: { id: "qwen4", provider: "metabolomics", contextWindow: 131_072 },
      sessionManager: { getBranch: () => branch },
      getContextUsage: () => ({ tokens: 61_000 }),
      ui: {
        notify: (m: string) => notices.push(String(m)),
        setFooter: (f?: typeof footerFactory) => {
          if (f) footerFactory = f;
        },
        setStatus: () => {},
        setWidget: () => {},
        custom: () => ({ close: () => {} }),
        onTerminalInput: () => () => {},
      },
      signal: undefined,
      isIdle: () => true,
      isProjectTrusted: () => false,
    },
  };
}

test("A9/A8: a real turn updates the footer, leaves messages untouched, and /context prints the tables", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "context-meter-"));
  try {
    const h = loadExtension();
    const notices: string[] = [];
    const s = sessionCtx(cwd, fixtureEntries, notices);

    // Resume: the branch is replayed, so the footer already shows history.
    await h.fire("session_start", { type: "session_start", reason: "resume" }, s.ctx);
    const resumed = s.footer!.render(160).join("\n");
    assert.match(resumed, /▕/, "meter present after session_start");
    assert.match(resumed, /cache 0%/, `resumed session shows its cache history: ${resumed}`);
    assert.match(resumed, /top: bash out \d+% · user \d+%/, `top consumers from history: ${resumed}`);

    // A new request: context_with_system is observe-only.
    const request = JSON.parse(JSON.stringify(fixtureMessages.slice(0, lastAssistant)));
    const frozen = JSON.parse(JSON.stringify(request));
    const results = await h.fire("context_with_system", { type: "context_with_system", messages: request }, s.ctx);
    assert.ok(results.length >= 1, "the handler is registered");
    assert.ok(
      results.every((r) => r === undefined),
      "no handler returns a replacement (observe-only)",
    );
    assert.deepEqual(request, frozen, "messages deep-equal after the hook");
    const inFlight = s.footer!.render(160).join("\n");
    assert.match(inFlight, /~top:/, "before the response the breakdown is an estimate");

    // The response: usage calibrates and moves the bar and the cache rate.
    const assistant = {
      role: "assistant",
      content: [{ type: "toolCall", id: "t1", name: "edit", arguments: { path: "a" } }],
      usage: { input: 8_000, output: 100, cacheRead: 24_000, cacheWrite: 0, reasoning: 0, totalTokens: 32_100 },
    };
    await h.fire("message_end", { type: "message_end", message: assistant }, s.ctx);
    const after = s.footer!.render(160).join("\n");
    assert.match(after, /▕██░░░░░░░░▏ 24% 32k\/131k/, `bar follows the response usage: ${after}`);
    assert.match(after, /cache 75%/, `last-request cache hit rate: ${after}`);
    assert.doesNotMatch(after, /~top:/, "calibrated, no estimate mark");
    assert.equal(visibleLines(after), 1, "one status row, no wrap");

    // /context: existing lines plus the tables.
    await h.commands.get("context")!.handler("", s.ctx);
    const text = notices.at(-1)!;
    assert.match(text, /=== Context ===/);
    assert.match(text, /Ledger events:/);
    assert.match(text, /=== Current request by category ===/);
    assert.match(text, /=== Session burn: tokens re-sent per category over 24 request\(s\) ===/);
    assert.match(text, /=== Prompt cache ===/);
    assert.match(text, /last request: 75%\s+session: 5%/);
    assert.match(text, /=== Declared tools never called this session ===/);
    assert.match(text, /10 of 13 declared: mission/);
    assert.match(text, /tool declarations:/);

    await h.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, s.ctx);
  } finally {
    await removeTree(cwd);
  }
});

function visibleLines(text: string): number {
  return text.split("\n").length;
}

test("A9: a real Pi ExtensionRunner leaves the transcript unchanged and the ledger sees it", async () => {
  const pi = await startPiSession({ factories: [extension as never] });
  try {
    assert.ok(pi.piHandlerCount("context_with_system") >= 1, "Pi holds our context_with_system handler");
    const runner = pi.session.extensionRunner as unknown as {
      emitContext(messages: unknown[]): Promise<unknown[]>;
    };
    const request = JSON.parse(JSON.stringify(fixtureMessages.slice(0, lastAssistant)));
    const out = await runner.emitContext(request);
    assert.deepEqual(out, request, "Pi's own runner returns the messages unchanged");
    assert.equal(out.length, request.length);
  } finally {
    await pi.close();
  }
});
