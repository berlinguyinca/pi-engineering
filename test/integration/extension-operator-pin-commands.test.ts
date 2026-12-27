/** An old mission's recorded pause and model pin stay visible; clearing the session's pin does not rewrite them. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import extension from "../../extensions/index.ts";
import { oldMission, writeOldMissions } from "../support/oldMissions.ts";

const exec = promisify(execFile);
type Command = { handler: (args: string, ctx: unknown) => Promise<void> | void };
type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

test("an old mission shows its pause and pin, and /engineering-model auto leaves its record alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-pin-commands-"));
  const commands = new Map<string, Command>();
  const handlers = new Map<string, Handler[]>();
  const notices: string[] = [];
  const ctx = {
    cwd: root,
    mode: "tui",
    signal: undefined,
    model: undefined,
    modelRegistry: undefined,
    getContextUsage: () => undefined,
    isIdle: () => true,
    ui: {
      notify: (text: string) => notices.push(text),
      custom: () => ({ close: () => {} }),
      setFooter: () => {},
      onTerminalInput: () => () => {},
    },
  };
  try {
    await exec("git", ["init", "-q"], { cwd: root });
    await exec(
      "git",
      ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "init"],
      {
        cwd: root,
      },
    );
    const id = await writeOldMissions(root, (store) => {
      const mission = oldMission(store, root, "pinned");
      store.updateMission(mission.mission_id, {
        operator_model_pin: { provider: "gw", id: "glm5.3-flash", set_at: new Date().toISOString() },
      });
      store.markOperatorPause(mission.mission_id);
      return mission.mission_id;
    });
    (extension as unknown as (api: unknown) => void)({
      on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
      registerCommand: (name: string, options: Command) => commands.set(name, options),
      registerTool: () => {},
      registerShortcut: () => {},
      registerFlag: () => {},
      getFlag: () => undefined,
      registerMessageRenderer: () => {},
      registerMarkdownTransformer: () => {},
      registerEntryRenderer: () => {},
      registerProvider: () => {},
      setModel: async () => true,
      events: { on: () => {}, emit: () => {} },
    });
    await commands.get("mission-status")!.handler("", ctx);
    const paused = new RegExp(`${id}[\\s\\S]*PAUSED by operator at \\S+`);
    assert.match(notices.join("\n"), paused);
    assert.match(notices.join("\n"), /model: gw\/glm5\.3-flash \(operator pin\)/);
    notices.length = 0;
    await commands.get("engineering-status")!.handler("", ctx);
    assert.match(notices.join("\n"), paused);

    notices.length = 0;
    await commands.get("engineering-model")!.handler("auto", ctx);
    assert.match(notices.join("\n"), /Operator model pin cleared/);
    notices.length = 0;
    await commands.get("mission-status")!.handler("", ctx);
    assert.match(notices.join("\n"), /\(operator pin\)/, "an old mission's record is not rewritten");
  } finally {
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    await rm(root, { recursive: true, force: true });
  }
});
