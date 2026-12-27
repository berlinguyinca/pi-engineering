/** `/engineer` and `/tournament` merge a reviewed candidate only when dropped names are swept and UI changes have design evidence. */
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { CommandVerifier } from "../../src/verify/Verifier.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";

const ADD = "export function add(a, b) {\n  return a + b;\n}\n";
const ACTOR = { type: "system" as const };
type Round = (rt: EngineeringRuntime, workItem: string, round: number, cwd: string) => Promise<void>;

/** A runtime whose implementer fixes the fixture and then does what `onRound` says, through the real Ledger. */
async function world(onRound: Round, agentYaml?: string) {
  const fixture = await makeFixtureRepo();
  const agentDir = `${fixture.root}-agent`;
  await mkdir(agentDir, { recursive: true });
  if (agentYaml) await writeFile(join(agentDir, "engineering.yaml"), agentYaml);
  const prompts: string[] = [];
  const live: { rt?: EngineeringRuntime } = {};
  const worker = new FakeWorkerExecutor({
    scout: () => ({ status: "completed", summary: "scouted" }),
    implementer: async (req) => {
      prompts.push(req.task);
      await writeFile(join(req.cwd, "src", "add.js"), ADD);
      const rt = live.rt!;
      await onRound(rt, rt.ledger.listWorkItems().at(-1)!.id, prompts.length, req.cwd);
      return { status: "completed", summary: "implemented" };
    },
    reviewer: () => ({ status: "completed", summary: "clean", details: { findings: [] } }),
    "clean-room-challenger": () => ({
      status: "completed",
      summary: "remove `add.legacy` first",
      details: { assessment: "remove `add.legacy` first" },
    }),
  });
  const rt = await EngineeringRuntime.open({ cwd: fixture.root, agentDir, worker, verifier: new CommandVerifier() });
  live.rt = rt;
  return {
    rt,
    prompts,
    merged: async () => (await readFile(join(fixture.root, "src", "add.js"), "utf8")) === ADD,
    close: async () => {
      await rt.close();
      await rm(agentDir, { recursive: true, force: true });
      await fixture.cleanup();
    },
  };
}

/** What `ledger_evidence` with kind "references" records. */
async function sweep(rt: EngineeringRuntime, decision: string, output: string) {
  const artifact = await rt.artifacts.put("evidence", `sweep-${Math.random().toString(36).slice(2)}`, output, "sweep");
  const evidence = await rt.ledger.recordEvidence(
    null,
    "references",
    "grep",
    "grep -rFn",
    0,
    "passed",
    {},
    [artifact.uri],
    "observed",
    null,
    ACTOR,
  );
  await rt.ledger.attachEvidence(decision, evidence.id, null, ACTOR);
}

const drop = (rt: EngineeringRuntime, workItem: string) =>
  rt.ledger.recordEntity("decision", "drop `room join`, it duplicates `herdr join`", "open", ACTOR, workItem);

test("a decision to drop a name holds the merge until a clean sweep is recorded, and the worker is told how", async () => {
  let decision = "";
  const w = await world(async (rt, workItem, round) => {
    if (round === 1) decision = (await drop(rt, workItem)).id;
    if (round === 2) await sweep(rt, decision, "docs/cli.md:3:run room join to start\n");
    if (round === 3) await sweep(rt, decision, "0 hits\n");
  });
  try {
    const report = await w.rt.engineer("add numbers");
    assert.equal(w.prompts.length, 3);
    assert.match(w.prompts[1]!, /drops "room join" with no reference sweep/);
    assert.match(w.prompts[1]!, new RegExp(`kind "references", entity "${decision}"`));
    assert.match(w.prompts[2]!, /docs\/cli\.md:3 \(document\)/);
    assert.equal(report.outcome, "promoted", report.refused_reason);
    assert.equal(report.refused_reason, undefined);
    assert.equal(await w.merged(), true);
  } finally {
    await w.close();
  }
});

test("without a sweep nothing is merged, and the report says why", async () => {
  const w = await world(async (rt, workItem, round) => {
    if (round === 1) await drop(rt, workItem);
  });
  try {
    const report = await w.rt.engineer("add numbers");
    assert.equal(report.outcome, "failed");
    assert.match(report.refused_reason ?? "", /no reference sweep/);
    assert.equal(await w.merged(), false);
  } finally {
    await w.close();
  }
});

test("a tournament winner is held back the same way", async () => {
  const w = await world(async (rt, workItem, round) => {
    if (round === 1) await drop(rt, workItem);
  });
  try {
    const report = await w.rt.tournament("add numbers", { n: 2 });
    assert.equal(report.outcome, "failed");
    assert.match(report.refused_reason ?? "", /no reference sweep/);
    assert.equal(await w.merged(), false);
  } finally {
    await w.close();
  }
});

test("the runtime's own clean-room assessment is not a decision to drop something", async () => {
  const w = await world(async () => {});
  try {
    const report = await w.rt.engineer("change the auth token security of add");
    const claims = w.rt.ledger.listEntities("decision", report.work_item.id).map((d) => d.claim);
    assert.ok(
      claims.some((claim) => claim.includes("add.legacy")),
      claims.join(),
    );
    assert.equal(report.outcome, "promoted", report.refused_reason);
  } finally {
    await w.close();
  }
});

const DESIGN = `autospec:\n  design_gate:\n    report: .autospec/reports/design-gates.json\n    ui_paths: ["src/ui/**"]\n    require_for_ui: true\n`;

test("with a required design gate, a UI change without evidence is not merged; other changes are", async () => {
  let ui = true;
  const w = await world(async (_rt, _workItem, _round, cwd) => {
    if (!ui) return;
    await mkdir(join(cwd, "src", "ui"), { recursive: true });
    await writeFile(join(cwd, "src", "ui", "a.js"), "export const a = 1;\n");
  }, DESIGN);
  try {
    const held = await w.rt.engineer("add numbers");
    assert.equal(held.outcome, "failed");
    assert.match(held.refused_reason ?? "", /design_gate/);
    assert.match(w.prompts[1]!, /commit the UI change first/);
    ui = false;
    const ran = await w.rt.engineer("add numbers");
    assert.equal(ran.outcome, "promoted", ran.refused_reason);
  } finally {
    await w.close();
  }
});

test("a broken autospec block holds the merge instead of switching the gate off", async () => {
  const w = await world(async () => {}, "autospec:\n  design_gate: 7\n");
  try {
    const report = await w.rt.engineer("add numbers");
    assert.equal(report.outcome, "failed");
    assert.match(report.refused_reason ?? "", /autospec_config/);
  } finally {
    await w.close();
  }
});
