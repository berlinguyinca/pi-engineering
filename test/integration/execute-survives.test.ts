/**
 * What `/execute` must guarantee before missions can go (MISSION-REMOVAL-PLAN.md, "Behaviour that must survive").
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { CommandVerifier } from "../../src/verify/Verifier.ts";
import { FakeWorkerExecutor, type FakeWorkerHandler } from "../../src/workers/FakeWorkerExecutor.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";

const ADD = `export function add(a, b) {\n  return a + b;\n}\n`;
const OUTAGE = {
  status: "failed" as const,
  summary: "Worker failed after 3 attempt(s): 503 Service Unavailable",
  error: "transient:server_unavailable",
};

/** Which plan task an implementer or reviewer prompt is about. */
const taskOf = (prompt: string) => (prompt.includes('"implement add"') ? "add" : "notes");

const implement: FakeWorkerHandler = async (req) => {
  if (taskOf(req.task) === "add") await writeFile(join(req.cwd, "src", "add.js"), ADD);
  else await writeFile(join(req.cwd, "notes.md"), "notes\n");
  return { status: "completed", summary: "implemented" };
};
const approve: FakeWorkerHandler = () => ({ status: "completed", summary: "clean", details: { findings: [] } });

function worker(over: Partial<Record<"implementer" | "reviewer" | "scout", FakeWorkerHandler>> = {}) {
  const task = (title: string, depends_on: number[], path: string) => ({
    title,
    kind: "implementation",
    risk: "medium",
    depends_on,
    scope_paths: [path],
  });
  return new FakeWorkerExecutor({
    planner: () => ({
      status: "completed",
      summary: "planned",
      details: { tasks: [task("implement add", [], "src/add.js"), task("write notes", [0], "notes.md")] },
    }),
    scout: () => ({ status: "completed", summary: "scouted" }),
    implementer: implement,
    reviewer: approve,
    ...over,
  });
}

const open = (cwd: string, w: FakeWorkerExecutor) =>
  EngineeringRuntime.open({ cwd, worker: w, verifier: new CommandVerifier() });
const statuses = (rt: EngineeringRuntime, plan: string) => rt.ledger.listTasks(plan).map((t) => t.status);

for (const role of ["implementer", "reviewer"] as const) {
  test(`an outage of the ${role} pauses the plan after one attempt, and running it again finishes it`, async () => {
    const fixture = await makeFixtureRepo();
    let down = true;
    let calls = 0;
    const healthy = role === "implementer" ? implement : approve;
    const rt = await open(
      fixture.root,
      worker({
        [role]: (req: Parameters<FakeWorkerHandler>[0]) => {
          calls++;
          return down ? OUTAGE : healthy(req);
        },
      }),
    );
    try {
      const before = await readFile(join(fixture.root, "src", "add.js"), "utf8");
      const id = (await rt.plan("add and notes")).plan_work_item.id;

      const paused = await rt.executePlan(id);
      assert.equal(paused.outcome, "paused");
      assert.equal(calls, 1, "an outage must not use up attempts");
      assert.match(paused.plan_work_item.blocked_reason ?? "", /server_unavailable/);
      assert.match(paused.summary ?? "", /\/execute .* again to continue/);
      assert.ok(!statuses(rt, id).some((s) => s === "failed" || s === "blocked"), statuses(rt, id).join());
      assert.equal(await readFile(join(fixture.root, "src", "add.js"), "utf8"), before, "nothing was promoted");

      down = false;
      const done = await rt.executePlan(id);
      assert.equal(done.outcome, "completed", done.summary ?? "");
      assert.equal(done.plan_work_item.id, id);
      assert.equal(rt.ledger.getWorkItem(id)?.status, "COMPLETED");
      assert.equal(rt.ledger.getWorkItem(id)?.blocked_reason ?? null, null);
      const worktrees = execFileSync("git", ["worktree", "list"], { cwd: fixture.root, encoding: "utf8" });
      assert.equal(worktrees.trim().split("\n").length, 1, `no worktree is left behind:\n${worktrees}`);
    } finally {
      await rt.close();
      await fixture.cleanup();
    }
  });
}

test("a task that fails on its own account still fails, even after an outage of the scout", async () => {
  const fixture = await makeFixtureRepo();
  let calls = 0;
  const rt = await open(
    fixture.root,
    worker({
      scout: () => OUTAGE,
      implementer: () => {
        calls++;
        return { status: "failed", summary: "gave up", error: "tool-loop" };
      },
    }),
  );
  try {
    const id = (await rt.plan("add and notes")).plan_work_item.id;
    assert.equal((await rt.executePlan(id)).outcome, "failed");
    assert.equal(calls, 3);
    assert.deepEqual(statuses(rt, id), ["failed", "blocked"]);
  } finally {
    await rt.close();
    await fixture.cleanup();
  }
});

test("work that fails validation is neither reviewed nor promoted", async () => {
  const fixture = await makeFixtureRepo();
  const broken = "export function add() {\n  return 0;\n}\n";
  const rt = await open(
    fixture.root,
    worker({
      implementer: async (req) => {
        await writeFile(join(req.cwd, "src", "add.js"), broken);
        return { status: "completed", summary: "all tests pass" };
      },
      reviewer: () => assert.fail("unvalidated work must not reach review"),
    }),
  );
  try {
    const id = (await rt.plan("add and notes")).plan_work_item.id;
    assert.equal((await rt.executePlan(id)).outcome, "failed");
    assert.notEqual(await readFile(join(fixture.root, "src", "add.js"), "utf8"), broken);
  } finally {
    await rt.close();
    await fixture.cleanup();
  }
});

test("parallel execution never runs two tasks that write the same file at once", async () => {
  const fixture = await makeFixtureRepo();
  let active = 0;
  let most = 0;
  let runs = 0;
  const same = (title: string) => ({
    title,
    kind: "implementation",
    risk: "medium",
    depends_on: [],
    scope_paths: ["src/add.js"],
  });
  const w = new FakeWorkerExecutor({
    planner: () => ({ status: "completed", summary: "p", details: { tasks: [same("first"), same("second")] } }),
    scout: () => ({ status: "completed", summary: "s" }),
    implementer: async (req) => {
      most = Math.max(most, ++active);
      runs++;
      await new Promise((resolve) => setTimeout(resolve, 200));
      await writeFile(join(req.cwd, "src", "add.js"), `${ADD}// ${runs}\n`);
      active--;
      return { status: "completed", summary: "i" };
    },
    reviewer: approve,
  });
  const rt = await open(fixture.root, w);
  try {
    const id = (await rt.plan("two edits of one file")).plan_work_item.id;
    const report = await rt.executePlan(id, { parallel: true, concurrency: 2 });
    assert.equal(report.outcome, "completed", report.summary ?? "");
    assert.equal(runs, 2);
    assert.equal(most, 1);
  } finally {
    await rt.close();
    await fixture.cleanup();
  }
});

test("a running plan is refused to a second runtime in the same session", async () => {
  const fixture = await makeFixtureRepo();
  let entered!: () => void;
  let proceed!: () => void;
  const running = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  const a = await open(
    fixture.root,
    worker({
      implementer: async (req) => {
        entered();
        await gate;
        return implement(req);
      },
    }),
  );
  const id = (await a.plan("add and notes")).plan_work_item.id;
  const b = await open(
    fixture.root,
    worker({ implementer: () => assert.fail("the second runtime must not start work") }),
  );
  try {
    const first = a.executePlan(id);
    await running;
    await assert.rejects(b.executePlan(id), /already running/);
    proceed();
    assert.equal((await first).outcome, "completed");
  } finally {
    await a.close();
    await b.close();
    await fixture.cleanup();
  }
});

/** Runs the plan in its own process, stuck inside the second task, until it is killed. */
const OTHER_PROCESS = `
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
const [repo, root, id] = process.argv.slice(1);
const { EngineeringRuntime } = await import(join(repo, "src/runtime/EngineeringRuntime.ts"));
const { CommandVerifier } = await import(join(repo, "src/verify/Verifier.ts"));
const { FakeWorkerExecutor } = await import(join(repo, "src/workers/FakeWorkerExecutor.ts"));
const worker = new FakeWorkerExecutor({
  scout: () => ({ status: "completed", summary: "s" }),
  implementer: async (req) => {
    if (!req.task.includes('"implement add"')) {
      process.stdout.write("IN-SECOND-TASK\\n");
      await new Promise((resolve) => setTimeout(resolve, 600000));
    }
    await writeFile(join(req.cwd, "src", "add.js"), ${JSON.stringify(ADD)});
    return { status: "completed", summary: "i" };
  },
  reviewer: () => ({ status: "completed", summary: "r", details: { findings: [] } }),
});
const rt = await EngineeringRuntime.open({ cwd: root, worker, verifier: new CommandVerifier() });
await rt.executePlan(id);
`;

test("a plan held by another process is refused; once that process dies it continues without repeating work", async () => {
  const fixture = await makeFixtureRepo();
  const ran: string[] = [];
  const rt = await open(
    fixture.root,
    worker({
      implementer: (req) => {
        ran.push(taskOf(req.task));
        return implement(req);
      },
    }),
  );
  const id = (await rt.plan("add and notes")).plan_work_item.id;
  const repo = join(import.meta.dirname, "../..");
  const other = spawn(process.execPath, ["--input-type=module", "-e", OTHER_PROCESS, repo, fixture.root, id], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    let log = "";
    await new Promise<void>((resolve, reject) => {
      other.stdout.on("data", (chunk) => {
        log += chunk;
        if (log.includes("IN-SECOND-TASK")) resolve();
      });
      other.stderr.on("data", (chunk) => {
        log += chunk;
      });
      other.on("exit", () => reject(new Error(`the other process ended early:\n${log}`)));
    });
    await assert.rejects(rt.executePlan(id), /held by session .*Nothing was started/);
    assert.deepEqual(ran, []);

    const gone = new Promise((resolve) => other.once("close", resolve));
    other.kill("SIGKILL");
    await gone;

    const done = await rt.executePlan(id);
    assert.equal(done.outcome, "completed", done.summary ?? "");
    assert.deepEqual(ran, ["notes"], "the finished task is not repeated");
  } finally {
    other.kill("SIGKILL");
    await rt.close();
    await fixture.cleanup();
  }
});

test("workers write only in their own worktree, and edits in the checkout survive", async () => {
  const fixture = await makeFixtureRepo();
  const cwds: string[] = [];
  const rt = await open(
    fixture.root,
    worker({
      implementer: async (req) => {
        cwds.push(req.cwd);
        assert.equal(
          execFileSync("git", ["status", "--porcelain", "draft.txt"], { cwd: fixture.root, encoding: "utf8" }).trim(),
          "?? draft.txt",
        );
        return implement(req);
      },
    }),
  );
  try {
    await writeFile(join(fixture.root, "draft.txt"), "mine\n");
    const id = (await rt.plan("add and notes")).plan_work_item.id;
    assert.equal((await rt.executePlan(id)).outcome, "completed");
    assert.equal(cwds.length, 2);
    assert.ok(cwds.every((cwd) => cwd !== fixture.root) && cwds[0] !== cwds[1], cwds.join());
    assert.equal(await readFile(join(fixture.root, "draft.txt"), "utf8"), "mine\n");
  } finally {
    await rt.close();
    await fixture.cleanup();
  }
});
