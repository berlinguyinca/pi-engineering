/**
 * A refused `herdr:` block must be visible in a main session. The emitter is built once per process, so this check has
 * a file of its own. HOME and the agent directory are temporary: no real host.json or engineering.yaml is read.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

test("a session with an invalid herdr: block shows one warning with the reason", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-herdr-note-"));
  const saved = { home: process.env.HOME, agent: process.env.PI_CODING_AGENT_DIR, off: process.env.HERDR_DISABLED };
  process.env.HOME = root;
  process.env.PI_CODING_AGENT_DIR = root;
  delete process.env.HERDR_DISABLED;
  await writeFile(
    join(root, "engineering.yaml"),
    "memory:\n  hindsight:\n    enabled: false\nherdr:\n  url: http://127.0.0.1:9\n  colour: red\n",
  );
  const handlers = new Map<string, Handler[]>();
  const notices: Array<{ text: string; level: string }> = [];
  const ctx = {
    cwd: root,
    mode: "tui",
    getContextUsage: () => undefined,
    isIdle: () => true,
    ui: {
      notify: (text: string, level: string) => notices.push({ text, level }),
      custom: () => ({ close: () => {} }),
      setFooter: () => {},
      onTerminalInput: () => () => {},
    },
  };
  try {
    const { default: extension } = await import("../../extensions/index.ts");
    (extension as unknown as (api: unknown) => void)({
      on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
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
    for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
    const herdr = () => notices.filter((n) => n.text.startsWith("herdr off:"));
    for (let i = 0; i < 300 && herdr().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(herdr(), [{ text: "herdr off: unknown keys colour", level: "warning" }]);
  } finally {
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    for (const [name, value] of [
      ["HOME", saved.home],
      ["PI_CODING_AGENT_DIR", saved.agent],
      ["HERDR_DISABLED", saved.off],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
