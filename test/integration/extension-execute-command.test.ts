import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import extension from "../../extensions/index.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";

type Command = { handler: (args: string, ctx: unknown) => Promise<void> | void };
type Handler = (event: unknown, ctx: unknown) => unknown;

/** The real `/execute` command in a repository, with planning and execution recorded instead of run. */
async function world(engineeringYaml: string, planOutcome: "planned" | "failed" = "planned") {
  const fixture = await makeFixtureRepo();
  await mkdir(join(fixture.root, ".pi"), { recursive: true });
  await writeFile(join(fixture.root, ".pi", "engineering.yaml"), engineeringYaml);
  const calls: string[] = [];
  const original = { plan: EngineeringRuntime.prototype.plan, run: EngineeringRuntime.prototype.executePlan };
  EngineeringRuntime.prototype.plan = async function (goal) {
    calls.push(`plan ${goal}`);
    const actor = { type: "system" as const };
    const item = await this.ledger.createWorkItem(goal, "low", [], actor);
    if (planOutcome === "planned") await this.ledger.createTask(item.id, goal, "implementation", "low", actor);
    return { plan_work_item: item, tasks: [], outcome: planOutcome, summary: "no usable plan" } as never;
  };
  EngineeringRuntime.prototype.executePlan = async function (id) {
    calls.push(`run ${this.ledger.getWorkItem(id)?.goal}`);
    // A run leaves a work item per task behind: newer than the plan, but not a plan.
    await this.ledger.createWorkItem("a task of the plan", "low", [], { type: "system" });
    const item = this.ledger.getWorkItem(id) ?? { id, status: "FAILED" };
    return { plan_work_item: item, order: [], outcome: "completed", summary: "" } as never;
  };
  const commands = new Map<string, Command>();
  const handlers = new Map<string, Handler[]>();
  const noop = () => {};
  (extension as unknown as (api: unknown) => void)({
    on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, options: Command) => commands.set(name, options),
    registerTool: noop,
    registerShortcut: noop,
    registerFlag: noop,
    getFlag: () => undefined,
    registerMessageRenderer: noop,
    registerMarkdownTransformer: noop,
    registerEntryRenderer: noop,
    setModel: async () => false,
    events: { on: noop, emit: noop },
  });
  const notices: string[] = [];
  const ctx = {
    cwd: fixture.root,
    mode: "tui",
    isIdle: () => true,
    getContextUsage: () => undefined,
    ui: {
      notify: (text: string) => notices.push(text),
      custom: () => ({ close: noop }),
      setFooter: noop,
      setWidget: noop,
      setStatus: noop,
      onTerminalInput: () => noop,
    },
  };
  return {
    calls,
    notices,
    execute: async (args: string) => commands.get("execute")?.handler(args, ctx),
    close: async () => {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
      EngineeringRuntime.prototype.plan = original.plan;
      EngineeringRuntime.prototype.executePlan = original.run;
      await fixture.cleanup();
    },
  };
}

test("/execute <request> plans and runs it; bare /execute continues that plan, not one of its tasks", async () => {
  const w = await world("planner_worker:\n  mode: single\n");
  try {
    await w.execute("");
    assert.match(w.notices.at(-1) ?? "", /^\/execute <request>/);
    await w.execute("add a health endpoint");
    await w.execute("");
    assert.deepEqual(w.calls, ["plan add a health endpoint", "run add a health endpoint", "run add a health endpoint"]);
  } finally {
    await w.close();
  }
});

test("/execute runs nothing when planning fails", async () => {
  const w = await world("planner_worker:\n  mode: single\n", "failed");
  try {
    await w.execute("add a health endpoint");
    assert.deepEqual(w.calls, ["plan add a health endpoint"]);
    assert.match(w.notices.at(-1) ?? "", /Planning failed: no usable plan/);
  } finally {
    await w.close();
  }
});

test("in planner/worker mode a request goes there, a plan id does not, and an unknown run is reported", async () => {
  const w = await world("planner_worker:\n  mode: planner-worker\n  provider: iw\n");
  try {
    await w.execute("add a health endpoint");
    assert.deepEqual(w.calls, []);
    assert.match(w.notices.at(-1) ?? "", /planner-worker|PW-/);
    await w.execute("PW-nope");
    assert.match(w.notices.at(-1) ?? "", /No planner\/worker run PW-nope/);
    await w.execute("WI-000000");
    assert.deepEqual(w.calls, ["run undefined"], "a plan id is never treated as a request");
  } finally {
    await w.close();
  }
});
