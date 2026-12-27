import assert from "node:assert/strict";
import { test } from "node:test";
import extension from "../../extensions/index.ts";

test("/room is registered next to the local /mission command (no collision) and explains a missing herdr block", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
  const pi = {
    on: () => {},
    registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> | void }) =>
      commands.set(name, options),
    registerTool: () => {},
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
  assert.ok(commands.has("room"));
  assert.ok(commands.has("mission"), "the local orchestrator command is untouched");
  const notices: Array<{ text: string; level: string }> = [];
  await commands
    .get("room")!
    .handler("", { ui: { notify: (text: string, level: string) => notices.push({ text, level }) } });
  // The test process has no herdr block in the agent dir (HERDR_DISABLED): a plain instruction, never a crash or a request.
  assert.equal(notices.length, 1);
  assert.notEqual(notices[0]!.level, "info");
});
