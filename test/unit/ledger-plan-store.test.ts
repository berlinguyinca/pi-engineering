import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "../../src/ledger/Ledger.ts";
import { LedgerPlanStore, type PlanRequest } from "../../src/plan/ledgerPlanStore.ts";
import type { PlanDecisionRecord, PlanRevisionRecord } from "../../src/plan/planRecords.ts";

const temp = () => mkdtempSync(join(tmpdir(), "pi-plan-store-"));
const request = (over: Partial<PlanRequest> = {}): PlanRequest => ({
  id: "plan-1",
  title: "t",
  goal: "g",
  repository: ".",
  baseRef: "HEAD",
  risk: "medium",
  ...over,
});
const revision = (n: number): PlanRevisionRecord => ({
  missionId: "plan-1",
  revision: n,
  planDigest: `d${n}`,
  parentRevision: n > 1 ? n - 1 : null,
  parentDigest: n > 1 ? `d${n - 1}` : null,
  riskClass: "low",
  complexityScore: 1,
  cause: "initial",
  planText: "x",
  tasks: [],
  createdAt: "2026-12-27T00:00:00.000Z",
});
const decision = (n: number): PlanDecisionRecord => ({
  missionId: "plan-1",
  revision: n,
  planDigest: `d${n}`,
  mode: "skip",
  outcome: "skipped",
  proceed: true,
  externalDecisionId: null,
  approvedBy: null,
  reason: "r",
  annotations: [],
  decidedAt: "2026-12-27T00:00:00.000Z",
});

test("records survive a restart, in order", async () => {
  const dir = temp();
  const a = await LedgerPlanStore.open(dir);
  assert.equal(await a.begin(request()), "ready");
  a.appendPlanRevision(revision(1));
  a.appendPlanDecision(decision(1));
  a.appendPlanRevision(revision(2));
  a.recordProjection("plan-1", { tasks: ["x"] });
  await a.flush();

  const b = await LedgerPlanStore.open(dir);
  assert.deepEqual(
    b.listPlanRevisions("plan-1").map((r) => r.planDigest),
    ["d1", "d2"],
  );
  assert.equal(b.listPlanDecisions("plan-1")[0]?.proceed, true);
  assert.deepEqual(b.projection("plan-1"), { tasks: ["x"] });
  assert.equal(b.listPlanRevisions("another").length, 0);
});

test("an id means one request: the same hash is ready, another hash is a conflict", async () => {
  const dir = temp();
  assert.equal(await (await LedgerPlanStore.open(dir)).begin(request({ requestHash: "h1" })), "ready");
  const later = await LedgerPlanStore.open(dir);
  assert.equal(await later.begin(request({ requestHash: "h1" })), "ready");
  assert.equal(await later.begin(request({ requestHash: "h2" })), "conflict");
  const ledger = await Ledger.create(join(dir, "ledger.jsonl"));
  assert.equal(ledger.listWorkItems().length, 1);
});

test("two stores opened before either writes agree on one request", async () => {
  const dir = temp();
  const a = await LedgerPlanStore.open(dir);
  const b = await LedgerPlanStore.open(dir);
  assert.equal(await a.begin(request({ requestHash: "h1" })), "ready");
  assert.equal(await b.begin(request({ requestHash: "h2" })), "conflict");
});

test("an id used by other work is refused and that work is untouched", async () => {
  const dir = temp();
  const ledger = await Ledger.create(join(dir, "ledger.jsonl"));
  const wi = await ledger.createWorkItem("real work", "low", ["."], { type: "user" });
  const before = readFileSync(join(dir, "ledger.jsonl"), "utf8");
  const store = await LedgerPlanStore.open(dir);
  assert.equal(await store.begin(request({ id: wi.id })), "conflict");
  assert.equal(readFileSync(join(dir, "ledger.jsonl"), "utf8"), before);
});

test("a failed write surfaces in flush, and nothing after it is written", async (t) => {
  const store = await LedgerPlanStore.open(temp());
  const ledger = (store as unknown as { ledger: Ledger }).ledger;
  await store.begin(request());
  const written: string[] = [];
  let calls = 0;
  t.mock.method(ledger, "emitEvent", async (type: string) => {
    if (++calls === 1) throw new Error("disk full");
    written.push(type);
  });
  store.appendPlanRevision(revision(1));
  store.appendPlanDecision(decision(1));
  await assert.rejects(store.flush(), /disk full/);
  assert.deepEqual(written, [], "a decision must not be recorded without its revision");
});
