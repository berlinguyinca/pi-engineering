/**
 * The live extension's tool surface: which tools are declared to the model by default, how the
 * operator widens it, and that pi's own and other extensions' tools and every slash command are
 * untouched.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import extension from "../../extensions/index.ts";
import { REQUIRED_COMMANDS } from "../../src/runtime/host/runtimeEntry.ts";
import { ENGINEERING_MODEL_TOOLS, LEAN_ACTIVE_TOOLS, setSessionToolProfile } from "../../src/tools/leanTools.ts";

type Registered = { name: string; exposure?: string; defaultActive?: boolean };
type Command = { handler: (args: string, ctx: unknown) => Promise<void> | void };

const FOREIGN = ["read", "bash", "edit", "mcp__srv__lookup"];

function load(env: string | undefined) {
  const saved = process.env.PI_ENGINEERING_TOOLS;
  if (env === undefined) delete process.env.PI_ENGINEERING_TOOLS;
  else process.env.PI_ENGINEERING_TOOLS = env;
  const tools = new Map<string, Registered>();
  const commands = new Map<string, Command>();
  // Mirrors pi: a direct/model-only tool activates on registration unless defaultActive is false.
  let active = [...FOREIGN];
  const pi = {
    on: () => {},
    registerCommand: (name: string, options: Command) => commands.set(name, options),
    registerTool: (tool: Registered) => {
      tools.set(tool.name, tool);
      const direct = tool.exposure === undefined || tool.exposure === "direct";
      if (direct && tool.defaultActive !== false && !active.includes(tool.name)) active.push(tool.name);
    },
    getAllTools: () => [...tools.keys()].map((name) => ({ name })),
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names.filter((n) => FOREIGN.includes(n) || tools.has(n));
    },
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerEntryRenderer: () => {},
    registerProvider: () => {},
    setModel: async () => true,
    events: { on: () => {}, emit: () => {} },
  };
  try {
    (extension as unknown as (api: unknown) => void)(pi);
  } finally {
    if (saved === undefined) delete process.env.PI_ENGINEERING_TOOLS;
    else process.env.PI_ENGINEERING_TOOLS = saved;
  }
  return { tools, commands, active: () => active };
}

afterEach(() => setSessionToolProfile(undefined));

test("default: only ledger_claim and ledger_evidence are declared; the other tools are registered, deferred and inactive", () => {
  const { tools, active } = load(undefined);
  for (const name of ENGINEERING_MODEL_TOOLS) assert.ok(tools.has(name), `${name} is registered`);
  const declared = active().filter((n) => ENGINEERING_MODEL_TOOLS.includes(n));
  assert.deepEqual([...declared].sort(), [...LEAN_ACTIVE_TOOLS].sort());
  for (const name of ENGINEERING_MODEL_TOOLS.filter((n) => !LEAN_ACTIVE_TOOLS.includes(n))) {
    assert.equal(tools.get(name)!.exposure, "deferred", `${name} stays reachable from codemode`);
  }
  assert.deepEqual(
    active().filter((n) => !ENGINEERING_MODEL_TOOLS.includes(n)),
    FOREIGN,
    "pi's own and other extensions' tools are untouched",
  );
});

test("PI_ENGINEERING_TOOLS=all declares every engineering tool", () => {
  const { active, tools } = load("all");
  assert.deepEqual(
    active()
      .filter((n) => ENGINEERING_MODEL_TOOLS.includes(n))
      .sort(),
    [...ENGINEERING_MODEL_TOOLS].sort(),
  );
  for (const name of ENGINEERING_MODEL_TOOLS) assert.equal(tools.get(name)!.exposure, undefined);
});

test("/engineering-tools all|lean|status switches the session and leaves foreign tools alone", async () => {
  const { commands, active } = load(undefined);
  const notices: string[] = [];
  const ctx = { ui: { notify: (text: string) => notices.push(text) } };
  const command = commands.get("engineering-tools")!;
  assert.ok(command, "the command is registered");

  await command.handler("all", ctx);
  assert.deepEqual(
    active()
      .filter((n) => ENGINEERING_MODEL_TOOLS.includes(n))
      .sort(),
    [...ENGINEERING_MODEL_TOOLS].sort(),
  );
  assert.match(notices.at(-1)!, /Engineering tools \(all\)/);

  await command.handler("lean", ctx);
  assert.deepEqual(
    active()
      .filter((n) => ENGINEERING_MODEL_TOOLS.includes(n))
      .sort(),
    [...LEAN_ACTIVE_TOOLS].sort(),
  );
  assert.match(notices.at(-1)!, /Engineering tools \(lean\).*not declared .*ledger_read/);
  assert.deepEqual(
    active().filter((n) => !ENGINEERING_MODEL_TOOLS.includes(n)),
    FOREIGN,
  );

  await command.handler("status", ctx);
  assert.match(notices.at(-1)!, /declared ledger_claim, ledger_evidence/);
  await command.handler("bogus", ctx);
  assert.match(notices.at(-1)!, /^\/engineering-tools \[lean\|all\|status\]/);
});

test("every slash command the runtime requires is still registered", () => {
  const { commands } = load(undefined);
  for (const name of [...REQUIRED_COMMANDS, "engineering-model"]) {
    assert.ok(commands.has(name), `/${name} is registered`);
  }
  for (const name of ["mission", "mission-status"]) assert.ok(!commands.has(name), `/${name} is gone`);
});
