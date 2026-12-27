/**
 * An old mission is in the history of the repository it ran in, not of whichever worktree the session is bound to now.
 * A session launched in a parent directory rebinds to a nested worktree as soon as a tool touches it; the parent's
 * missions must stay readable.
 */
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import extension, { settleWorkspaceActivity } from "../../extensions/index.ts";
import { RuntimeSession } from "../../src/runtime/isolation/RuntimeSession.ts";
import { makeGitRepo } from "../support/childSessions.ts";
import { oldMission, writeOldMissions } from "../support/oldMissions.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Command = { handler: (args: string, ctx: unknown) => Promise<void> | void };
interface ToolLike {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ content: Array<{ text: string }> }>;
}

function loadHarness() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Command>();
  const tools = new Map<string, ToolLike>();
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, options: Command) => commands.set(name, options),
    registerTool: (tool: ToolLike) => tools.set(tool.name, tool),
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
  return { handlers, commands, tools };
}

function ctxFor(cwd: string, sessionId?: string) {
  const notices: Array<{ text: string; level: string }> = [];
  return {
    notices,
    ctx: {
      cwd,
      hasUI: false,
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
      },
      sessionManager: { getSessionId: () => sessionId },
    },
  };
}

async function touch(handlers: Map<string, Handler[]>, cwd: string, path: string): Promise<void> {
  for (const handler of handlers.get("tool_execution_start") ?? []) {
    await handler({ type: "tool_execution_start", toolCallId: "t", toolName: "read", args: { path } }, ctxFor(cwd).ctx);
  }
  await settleWorkspaceActivity();
}

describe("mission commands resolve the runtime whose history holds the mission", () => {
  const cleanup: string[] = [];
  // A private control directory, as extension-session-control does: the shared
  // default is not guaranteed to exist or be writable on a CI runner.
  const previousControlDir = process.env.PI_ENGINEERING_CONTROL_DIR;
  before(async () => {
    const control = await mkdtemp(join(tmpdir(), "pi-eng-owning-control-"));
    cleanup.push(control);
    process.env.PI_ENGINEERING_CONTROL_DIR = control;
  });
  after(async () => {
    if (previousControlDir === undefined) delete process.env.PI_ENGINEERING_CONTROL_DIR;
    else process.env.PI_ENGINEERING_CONTROL_DIR = previousControlDir;
    for (const dir of cleanup) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function parentWithMission(prefix: string) {
    const workspace = realpathSync(await mkdtemp(join(tmpdir(), prefix)));
    cleanup.push(workspace);
    await makeGitRepo(workspace);
    const alpha = await makeGitRepo(join(workspace, "alpha"));
    const mission = await writeOldMissions(workspace, (store) => oldMission(store, workspace, "parent mission"));
    const { handlers, commands, tools } = loadHarness();
    // The parent launch opens (and binds to) the parent runtime through the extension.
    await tools.get("ledger_read")!.execute("1", {}, undefined, undefined, ctxFor(workspace).ctx);
    return { workspace, alpha, handlers, commands, tools, mission };
  }

  it("explains a mission of the parent repository after the session rebinds to a nested worktree", async () => {
    const { workspace, alpha, handlers, commands, mission } = await parentWithMission("pi-eng-owning-");
    const session = RuntimeSession.current();
    const sessionId = `owning-runtime-${process.pid}`;
    const { ctx, notices } = ctxFor(workspace, sessionId);
    for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
    try {
      await touch(handlers, workspace, join(alpha, "README.md"));
      assert.equal(session.binding?.worktreePath, alpha, "session is bound to the nested worktree");

      await commands.get("mission")!.handler(`why ${mission.mission_id}`, ctx);
      assert.match(notices.at(-1)?.text ?? "", new RegExp(`Mission ${mission.mission_id} \\[NEW\\] parent mission`));
    } finally {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    }
  });
});
