/** `plan_review:` holds back the workers of `/execute` and of planner/worker runs until the exact plan is approved. */
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { PlannerWorkerExecutor } from "../../src/plannerWorker/executor.ts";
import { fetchCatalog } from "../../src/plannerWorker/gateway.ts";
import { GatewayChatWorkerExecutor } from "../../src/plannerWorker/gatewayWorker.ts";
import { RoleResolver } from "../../src/plannerWorker/resolver.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { CommandVerifier } from "../../src/verify/Verifier.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";
import { startGatewayServer } from "../support/gatewayServer.ts";

const ADD = "export function add(a, b) {\n  return a + b;\n}\n";

/** A repository, an agent directory holding `yaml`, and a runtime whose implementer is counted. */
async function world(yaml: string | null) {
  const fixture = await makeFixtureRepo();
  const agentDir = join(fixture.root, "..", `agent-${process.pid}-${Date.now()}`);
  await mkdir(agentDir, { recursive: true });
  if (yaml) await writeFile(join(agentDir, "engineering.yaml"), yaml);
  const counts = { implementer: 0 };
  const worker = new FakeWorkerExecutor({
    planner: () => ({
      status: "completed",
      summary: "planned",
      details: {
        tasks: [
          { title: "implement add", kind: "implementation", risk: "low", depends_on: [], scope_paths: ["src/add.js"] },
        ],
      },
    }),
    scout: () => ({ status: "completed", summary: "scouted" }),
    implementer: async (req) => {
      counts.implementer++;
      await writeFile(join(req.cwd, "src", "add.js"), ADD);
      return { status: "completed", summary: "implemented" };
    },
    reviewer: () => ({ status: "completed", summary: "clean", details: { findings: [] } }),
  });
  const rt = await EngineeringRuntime.open({ cwd: fixture.root, agentDir, worker, verifier: new CommandVerifier() });
  return {
    fixture,
    agentDir,
    rt,
    counts,
    decisions: () => rt.ledger.events().filter((e) => e.type === "plan.review_recorded").length,
    close: async () => {
      await rt.close();
      await rm(agentDir, { recursive: true, force: true });
      await fixture.cleanup();
    },
  };
}

const REQUIRE = "plan_review:\n  modes: {low: require, medium: require, high: require, critical: require}\n";

test("without plan_review, /execute runs the plan and records no review", async () => {
  const w = await world(null);
  try {
    const plan = await w.rt.plan("add numbers");
    const ran = await w.rt.executePlan(plan.plan_work_item.id);
    assert.equal(ran.outcome, "completed", ran.summary ?? "");
    assert.equal(w.decisions(), 0);
  } finally {
    await w.close();
  }
});

test("a required review without a reviewer starts no worker; once the policy allows the plan, it runs", async () => {
  const w = await world(REQUIRE);
  try {
    const id = (await w.rt.plan("add numbers")).plan_work_item.id;
    const held = await w.rt.executePlan(id);
    assert.equal(held.outcome, "blocked");
    assert.match(held.summary ?? "", /plan review: .*blocked/);
    assert.match(held.plan_work_item.blocked_reason ?? "", /plan review/);
    assert.equal(w.counts.implementer, 0);

    await writeFile(
      join(w.agentDir, "engineering.yaml"),
      `${REQUIRE}  override: {mode: skip, reason: "reviewed by hand", operator: "test"}\n`,
    );
    const ran = await w.rt.executePlan(id);
    assert.equal(ran.outcome, "completed", ran.summary ?? "");
    assert.equal(w.counts.implementer, 1);
    const revisions = w.rt.ledger
      .events(id)
      .filter((e) => e.type === "plan.review_recorded" && e.payload.kind === "revision");
    assert.equal(revisions.length, 1, "the same plan is one revision, however often it is continued");
  } finally {
    await w.close();
  }
});

test("a malformed plan_review block fails closed and names the problem", async () => {
  const w = await world('plan_review:\n  enabled: "true"\n');
  try {
    const id = (await w.rt.plan("add numbers")).plan_work_item.id;
    const held = await w.rt.executePlan(id);
    assert.equal(held.outcome, "blocked");
    assert.match(held.summary ?? "", /plan_review\.enabled must be true or false/);
    assert.equal(w.counts.implementer, 0);
  } finally {
    await w.close();
  }
});

const contract = (id: string) => ({
  task_id: id,
  objective: `write ${id}`,
  depends_on: [],
  scope: { allowed: [`src/${id}/**`] },
  acceptance: [`${id} exists`],
  verification: [`test -f src/${id}/done.txt`],
});

/** A planner/worker run against a gateway whose first implementer is blocked when `replan` is set. */
async function plannerWorker(reviewPlan: (ids: string[]) => string | null, replan = false) {
  const fixture = await makeFixtureRepo();
  const implemented: string[] = [];
  let plans = 0;
  const server = await startGatewayServer({
    models: [
      { id: "flash-a", x_capabilities: ["coding.planning", "coding.review"], x_context_window: 131072, x_state: "hot" },
      { id: "big-b", x_capabilities: ["coding.implementation"], x_context_window: 262144, x_state: "hot" },
    ],
    respond: (req) => {
      if (req.system.startsWith("You are the PLANNER"))
        return { content: JSON.stringify({ contracts: [contract(plans++ === 0 ? "one" : "two")] }) };
      if (req.system.startsWith("You are an IMPLEMENTER")) {
        const id = /task_id: ([\w.-]+)/.exec(req.user)?.[1] ?? "";
        implemented.push(id);
        if (replan && id === "one")
          return {
            content: JSON.stringify({
              status: "blocked",
              summary: "wrong contract",
              evidence: "src/one requires an API that does not exist in this repo",
            }),
          };
        return {
          content: JSON.stringify({
            status: "completed",
            summary: `did ${id}`,
            files: [{ path: `src/${id}/done.txt`, content: id }],
          }),
        };
      }
      return { content: JSON.stringify({ status: "pass", issues: [], required_changes: [] }) };
    },
  });
  const conn = { baseUrl: server.baseUrl };
  const executor = () =>
    new PlannerWorkerExecutor({
      repoRoot: fixture.root,
      stateDir: join(fixture.root, ".pi-eng", "planner-worker", "PW-review"),
      concurrency: 1,
      worker: new GatewayChatWorkerExecutor({ ...conn, defaultModel: "flash-a" }),
      resolver: new RoleResolver({ provider: "p", loadCatalog: () => fetchCatalog(conn) }),
      reviewPlan: async (_goal, contracts) => reviewPlan(contracts.map((c) => c.task_id)),
    });
  return {
    implemented,
    run: () =>
      executor().run({
        mission_id: "PW-review",
        summary: "write one",
        architectural_context: [],
        acceptance_criteria: [],
        constraints: [],
      }),
    resume: () => executor().resume(),
    close: async () => {
      await server.close();
      await fixture.cleanup();
    },
  };
}

test("a refused planner/worker plan starts no implementer, and resuming asks again and runs it", async () => {
  let approved = false;
  const w = await plannerWorker(() => (approved ? null : "plan review: not approved"));
  try {
    const refused = await w.run();
    assert.equal(refused.status, "rejected");
    assert.equal(refused.failure_reason, "plan review: not approved");
    assert.deepEqual(w.implemented, []);
    approved = true;
    const resumed = await w.resume();
    assert.equal(resumed.status, "completed", resumed.failure_reason ?? "");
    assert.deepEqual(w.implemented, ["one"]);
  } finally {
    await w.close();
  }
});

test("a replan is a different plan: its new contracts do not run until they are approved", async () => {
  const asked: string[][] = [];
  const w = await plannerWorker((ids) => {
    asked.push(ids);
    return ids.includes("two") ? "plan review: replan not approved" : null;
  }, true);
  try {
    const report = await w.run();
    assert.notEqual(report.status, "completed");
    assert.deepEqual(asked, [["one"], ["two"]]);
    assert.ok(!w.implemented.includes("two"), w.implemented.join());
    assert.match(report.contracts[0]?.blocked_reason ?? "", /replan not approved/);
  } finally {
    await w.close();
  }
});
