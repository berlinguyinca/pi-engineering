/**
 * Lineage events (T02, Pi side): typed node/edge events with stable ids,
 * emitted from the real transition points and only when an emitter is configured.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { WorkGraph } from "../../src/platform/WorkGraph.ts";
import { JsonlEventStore } from "../../src/platform/eventstore/jsonl.ts";
import { HerdrAgentRuntime } from "../../src/runtime/herdr/HerdrAgentRuntime.ts";
import type { HerdrAgent, HerdrCli, HerdrStatus } from "../../src/runtime/herdr/HerdrCli.ts";
import type { EnvelopeV2 } from "../../src/runtime/herdr/envelope.ts";
import { EnvelopeStore } from "../../src/runtime/herdr/envelopeStore.ts";
import { LineageEmitter, createLineageEmitter } from "../../src/runtime/herdr/lineage.ts";
import { LineageAttempt } from "../support/lineageAttempt.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "pi-lineage-"));
  dirs.push(d);
  return d;
}

function rig(source = "pi-hosta-00000001") {
  const dir = tmp();
  const store = new EnvelopeStore({ dir, source });
  const emitter = createLineageEmitter({ store }, { host: source })!;
  return { dir, store, emitter };
}

async function lineageEvents(store: EnvelopeStore, emitter: LineageEmitter): Promise<EnvelopeV2[]> {
  await emitter.idle();
  return (await store.outbox.pending()).filter((e) => e.entity_type === "lineage");
}

const edges = (events: EnvelopeV2[], type?: string) =>
  events
    .filter((e) => e.event_type === "edge.add" && (!type || e.payload.edge_type === type))
    .map((e) => e.payload as { edge_type: string; from_id: string; to_id: string; attrs?: Record<string, unknown> });
const nodeIds = (events: EnvelopeV2[]) =>
  new Set(events.filter((e) => e.event_type === "node.upsert").map((e) => String(e.payload.node_id)));

/** Every edge endpoint was upserted as a node at or before the edge, in the same stream. */
function assertEndpointsUpserted(events: EnvelopeV2[]): void {
  const upserted = new Map<string, number>();
  for (const e of events) {
    if (e.event_type === "node.upsert") {
      const id = String(e.payload.node_id);
      if (!upserted.has(id)) upserted.set(id, e.source_sequence);
    }
  }
  const all = events.filter((e) => e.event_type === "edge.add");
  for (const e of all) {
    const p = e.payload as { from_id: string; to_id: string };
    for (const end of [p.from_id, p.to_id]) {
      const at = upserted.get(end);
      assert.ok(at !== undefined && at < e.source_sequence, `edge endpoint ${end} must be upserted before the edge`);
    }
  }
}

const SHA = "a".repeat(40);

const attemptRig = (emitter: LineageEmitter) =>
  new LineageAttempt(emitter, { agent: "task-a", attempt: "EXE-1", missionId: "MSN-lin" });

/** A handoff record moving through its states, as the session handoff reports it. */
function handOff(emitter: LineageEmitter, id: string, from: string, to: string): void {
  const base = { id, kind: "context", missionId: "MSN-lin", fromSession: from, fromGeneration: 1 };
  emitter.handoff({ ...base, state: "prepared" });
  emitter.handoff({ ...base, state: "validated" });
  emitter.handoff({ ...base, state: "acknowledged", toSession: to, toGeneration: 2 });
}

describe("lineage: spawn vs handoff", () => {
  it("emits distinct spawn and handoff edge types with the contract direction", async () => {
    const { store: envStore, emitter } = rig();
    const graph = WorkGraph.create(JsonlEventStore.inMemory());
    graph.setLineage(emitter);
    const parent = graph.createWorker({ projectId: "P", role: "lead" });
    const child = graph.createWorker({ projectId: "P", role: "helper", parentWorkerId: parent.id });

    handOff(emitter, "hf-1", "s-old", "s-new");

    const events = await lineageEvents(envStore, emitter);
    const spawn = edges(events, "spawn");
    const handoff = edges(events, "handoff");
    assert.ok(spawn.some((e) => e.from_id === `agent:${parent.id}` && e.to_id === `agent:${child.id}`));
    assert.ok(spawn.some((e) => e.from_id === `attempt:${parent.id}.g1` && e.to_id === `attempt:${child.id}.g1`));
    assert.deepEqual(
      handoff.map((e) => [e.from_id, e.to_id]),
      [["session:s-old", "session:s-new"]],
    );
    assert.equal(
      spawn.some((e) => e.to_id.startsWith("session:")),
      false,
    );
    assert.equal(
      handoff.some((e) => e.from_id.startsWith("agent:")),
      false,
    );
    const handoffNode = events.filter((e) => e.event_type === "node.upsert" && e.payload.node_id === "handoff:hf-1");
    assert.deepEqual(
      handoffNode.map((e) => e.payload.state),
      ["prepared", "validated", "acknowledged"],
    );
    for (const e of events) {
      assert.equal(e.entity_type, "lineage");
      assert.equal(e.visibility_scope, "private");
    }
    assertEndpointsUpserted(events);
    for (const session of ["session:s-old", "session:s-new"]) assert.ok(nodeIds(events).has(session), session);
  });

  it("a same-session generation bump is not a rollover: no handoff edge and no new session", async () => {
    const { store: envStore, emitter } = rig();
    handOff(emitter, "hf-gen", "s-1", "s-1");
    const events = await lineageEvents(envStore, emitter);
    assert.equal(edges(events, "handoff").length, 0);
    assert.equal(
      [...nodeIds(events)].some((id) => id.startsWith("session:")),
      false,
    );
  });
});

describe("lineage: no parent, no spawn edge", () => {
  it("a worker without a parent emits no spawn edge", async () => {
    const { store: envStore, emitter } = rig();
    const graph = WorkGraph.create(JsonlEventStore.inMemory());
    graph.setLineage(emitter);
    graph.createWorker({ projectId: "P", role: "solo" });
    attemptRig(emitter);
    const events = await lineageEvents(envStore, emitter);
    assert.ok(events.length > 0);
    assert.equal(edges(events, "spawn").length, 0);
  });

  it("a restart is a new attempt of the same agent and does not re-add the spawn edge", async () => {
    const { store: envStore, emitter } = rig();
    const graph = WorkGraph.create(JsonlEventStore.inMemory());
    graph.setLineage(emitter);
    const parent = graph.createWorker({ projectId: "P", role: "lead" });
    const child = graph.createWorker({ projectId: "P", role: "helper", parentWorkerId: parent.id });
    graph.restart(child.id);
    const events = await lineageEvents(envStore, emitter);
    const attempts = [...nodeIds(events)].filter((id) => id.startsWith(`attempt:${child.id}`));
    assert.deepEqual(attempts.sort(), [`attempt:${child.id}.g1`, `attempt:${child.id}.g2`]);
    assert.equal([...nodeIds(events)].filter((id) => id === `agent:${child.id}`).length, 1, "one logical agent");
    assert.equal(edges(events, "spawn").filter((e) => e.to_id === `attempt:${child.id}.g2`).length, 0);
  });

  it("the Herdr runtime emits a spawn edge only when parentRuntimeId is given", async () => {
    const { store: envStore, emitter } = rig();
    const rt = new HerdrAgentRuntime({ cli: new FakeCli(), lineage: emitter });
    const lead = await rt.create({ role: "lead", objective: "o" });
    await rt.start(lead);
    const child = await rt.create({ role: "helper", objective: "o", parentRuntimeId: lead });
    await rt.start(child);
    await rt.terminate(child);
    const events = await lineageEvents(envStore, emitter);
    assert.deepEqual(
      edges(events, "spawn").map((e) => [e.from_id, e.to_id]),
      [
        [`agent:${lead}`, `agent:${child}`],
        [`attempt:${lead}`, `attempt:${child}`],
      ],
    );
    const ended = events.filter(
      (e) => e.event_type === "node.state" && !/^(tab|pane):/.test(String(e.payload.node_id)),
    );
    assert.deepEqual(
      ended.map((e) => [e.payload.node_id, e.payload.state]),
      [[`attempt:${child}`, "cancelled"]],
      "terminate ends the attempt; the logical agent gets no state change",
    );
  });
});

describe("lineage: hook-level dedupe", () => {
  it("a repeated start/terminate/complete at the hook does not add events", async () => {
    const { store: envStore, emitter } = rig();
    const rt = new HerdrAgentRuntime({ cli: new FakeCli(), lineage: emitter });
    const lead = await rt.create({ role: "lead", objective: "o" });
    const child = await rt.create({ role: "helper", objective: "o", parentRuntimeId: lead });
    await rt.start(child);
    await rt.terminate(child);
    const once = (await lineageEvents(envStore, emitter)).length;
    assert.ok(once > 0);
    await rt.start(child);
    await rt.terminate(child);
    assert.equal((await lineageEvents(envStore, emitter)).length, once, "runtime hooks dedupe");

    const graph = WorkGraph.create(JsonlEventStore.inMemory());
    graph.setLineage(emitter);
    const w = graph.createWorker({ projectId: "P", role: "r" });
    graph.complete(w.id);
    const afterFirst = (await lineageEvents(envStore, emitter)).length;
    await new Promise((r) => setTimeout(r, 5));
    graph.complete(w.id);
    assert.equal((await lineageEvents(envStore, emitter)).length, afterFirst, "WorkGraph terminal state dedupes");
  });
});

describe("lineage: session rollover and migration", () => {
  it("a new session under the same attempt keeps agent and attempt ids", async () => {
    const { store: envStore, emitter } = rig();
    const attempt = attemptRig(emitter);
    attempt.onSession("sess-1");
    attempt.onSession("sess-2");
    const events = await lineageEvents(envStore, emitter);
    // Field-bearing upserts only: an edge endpoint also gets an empty "ensure" upsert (no fields, no ownership).
    const sessions = events.filter(
      (e) => e.event_type === "node.upsert" && String(e.payload.node_id).startsWith("session:") && e.payload.attrs,
    );
    assert.deepEqual(
      sessions.map((e) => e.payload.node_id),
      ["session:sess-1", "session:sess-2"],
    );
    for (const s of sessions) {
      const attrs = s.payload.attrs as Record<string, unknown>;
      assert.equal(attrs.agent_id, "agent:task-a");
      assert.equal(attrs.attempt_id, "attempt:EXE-1");
    }
    assert.equal((sessions[1]?.payload.attrs as Record<string, unknown>).previous_session_id, "session:sess-1");
    const rolled = events.filter((e) => e.event_type === "node.state" && e.payload.state === "rolled_over");
    assert.deepEqual(
      rolled.map((e) => e.payload.node_id),
      ["session:sess-1"],
    );
    // exactly one logical agent / attempt across the whole run
    assert.deepEqual(
      [...nodeIds(events)].filter((id) => id.startsWith("agent:") || id.startsWith("attempt:")).sort(),
      ["agent:task-a", "attempt:EXE-1"].sort(),
    );
  });

  it("a rollover records the handoff edge between the two sessions from structured evidence", async () => {
    const { store: envStore, emitter } = rig();
    const attempt = attemptRig(emitter);
    attempt.onSession("sess-1");
    attempt.onSession("sess-2");
    const events = await lineageEvents(envStore, emitter);
    const handoffs = edges(events, "handoff");
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0]?.from_id, "session:sess-1");
    assert.equal(handoffs[0]?.to_id, "session:sess-2");
    assert.equal(handoffs[0]?.attrs?.source, "session_id_change");
  });

  it("ten sequential rollovers form one ordered handoff chain under one agent and attempt", async () => {
    const { store: envStore, emitter } = rig();
    const attempt = attemptRig(emitter);
    for (let i = 1; i <= 11; i++) {
      attempt.onSession(`sess-${i}`);
    }
    const events = await lineageEvents(envStore, emitter);
    const chain = edges(events, "handoff").map((e) => `${e.from_id}>${e.to_id}`);
    assert.deepEqual(
      chain,
      Array.from({ length: 10 }, (_, i) => `session:sess-${i + 1}>session:sess-${i + 2}`),
    );
    assert.deepEqual(
      [...nodeIds(events)].filter((id) => id.startsWith("agent:") || id.startsWith("attempt:")).sort(),
      ["agent:task-a", "attempt:EXE-1"].sort(),
    );
    const rolled = events.filter((e) => e.event_type === "node.state" && e.payload.state === "rolled_over");
    assert.equal(rolled.length, 10, "every session but the last is rolled_over");
  });

  it("a verified checkpoint adds a checkpoint artifact produced by the attempt", async () => {
    const { store: envStore, emitter } = rig();
    attemptRig(emitter).checkpoint("TCP-lin", SHA);
    const events = await lineageEvents(envStore, emitter);
    const produced = edges(events, "produced");
    assert.deepEqual(
      produced.map((e) => [e.from_id, e.to_id, e.attrs?.commit]),
      [["attempt:EXE-1", "artifact:TCP-lin", SHA]],
    );
    assertEndpointsUpserted(events);
    const node = events.find((e) => e.payload.node_id === "artifact:TCP-lin" && e.event_type === "node.upsert");
    assert.equal((node?.payload.attrs as Record<string, unknown>).kind, "checkpoint");
  });
});

describe("lineage: dedupe and ids", () => {
  it("a retry of the same transition dedupes; a repeated transition with a new discriminator does not", async () => {
    const { store, emitter } = rig();
    const spawn = (transition: string) =>
      emitter.workerSpawned({ agent: "a1", attempt: "t1", parentAgent: "p1", transition });
    spawn("created");
    spawn("created");
    await emitter.idle();
    const once = (await store.outbox.pending()).length;
    assert.equal(once, 4, "agent + attempt + parent endpoint + spawn edge, no duplicates");
    spawn("created");
    await emitter.idle();
    assert.equal((await store.outbox.pending()).length, once);

    emitter.attemptState({ attempt: "t1" }, "blocked", "block@1");
    emitter.attemptState({ attempt: "t1" }, "running", "run@2");
    emitter.attemptState({ attempt: "t1" }, "blocked", "block@3");
    emitter.attemptState({ attempt: "t1" }, "blocked", "block@3");
    await emitter.idle();
    const states = (await store.outbox.pending()).filter((e) => e.event_type === "node.state");
    assert.equal(states.length, 3);
    assert.equal(new Set(states.map((e) => e.event_id)).size, 3);
    assert.equal(states.filter((e) => e.payload.state === "blocked").length, 2, "blocked twice, legitimately");
  });

  it("does not emit unknown kinds, unbound reviewed/validated edges, self edges or empty ids", async () => {
    const { store, emitter } = rig();
    emitter.nodeUpsert("widget:1", {}, "t");
    emitter.nodeUpsert("agent:", {}, "t");
    emitter.edgeAdd("validated", "agent:a", "commit:c", "t");
    emitter.edgeAdd("reviewed", "agent:a", "commit:c", "t", { plan_digest: "" });
    emitter.edgeAdd("spawn", "agent:a", "agent:a", "t");
    emitter.edgeAdd("mentions" as never, "agent:a", "agent:b", "t");
    emitter.workerSpawned({ agent: "", attempt: "x", transition: "t" });
    await emitter.idle();
    assert.equal((await store.outbox.pending()).length, 0);
    assert.equal(emitter.stats().dropped, 7);
    emitter.edgeAdd("validated", "agent:a", "commit:c", "t", { commit: SHA });
    await emitter.idle();
    assert.equal((await store.outbox.pending()).length, 3, "both endpoints upserted, then the edge");
  });
});

describe("lineage: attempt state transitions", () => {
  const stateEvents = (events: EnvelopeV2[]) =>
    events
      .filter((e) => e.event_type === "node.state" && !/^(tab|pane):/.test(String(e.payload.node_id)))
      .map((e) => [e.payload.node_id, e.payload.state]);

  it("Herdr: terminate on a completed worker is a no-op; wait failures emit failed; resume emits running", async () => {
    const { store: envStore, emitter } = rig();
    const cli = new FakeCli();
    const rt = new HerdrAgentRuntime({ cli, lineage: emitter });
    const a = await rt.create({ role: "r", objective: "o" });
    await rt.start(a);
    cli.waitStatus = "done";
    await rt.waitFor(a);
    await rt.terminate(a);
    assert.deepEqual(
      stateEvents(await lineageEvents(envStore, emitter)),
      [[`attempt:${a}`, "done"]],
      "done is not flipped",
    );

    const b = await rt.create({ role: "r", objective: "o" });
    await rt.start(b);
    cli.waitThrows = true;
    await assert.rejects(rt.waitFor(b), /timed out/);
    const failed = (await lineageEvents(envStore, emitter)).filter(
      (e) => e.event_type === "node.state" && e.payload.node_id === `attempt:${b}`,
    );
    assert.deepEqual(
      failed.map((e) => e.payload.state),
      ["failed"],
    );
    cli.waitThrows = false;
  });

  it("Herdr: polling a blocked worker adds one event; blocked -> working emits running", async () => {
    const { store: envStore, emitter } = rig();
    const cli = new FakeCli();
    const rt = new HerdrAgentRuntime({ cli, lineage: emitter });
    const a = await rt.create({ role: "r", objective: "o" });
    await rt.start(a);
    cli.waitStatus = "blocked";
    for (let i = 0; i < 5; i++) await rt.waitFor(a);
    assert.deepEqual(stateEvents(await lineageEvents(envStore, emitter)), [[`attempt:${a}`, "blocked"]]);
    cli.waitStatus = "working";
    await rt.waitFor(a);
    cli.waitStatus = "blocked";
    await rt.waitFor(a);
    const states = stateEvents(await lineageEvents(envStore, emitter)).map((s) => s[1]);
    assert.deepEqual(states, ["blocked", "running", "blocked"]);
    const ids = (await lineageEvents(envStore, emitter))
      .filter((e) => e.event_type === "node.state")
      .map((e) => e.event_id);
    assert.equal(new Set(ids).size, 3, "a repeated state is a distinct event only after a real change");
  });

  it("WorkGraph: same-millisecond changes stay distinct, repeats dedupe, completed is final", async () => {
    const { store: envStore, emitter } = rig();
    const graph = WorkGraph.create(JsonlEventStore.inMemory());
    graph.setLineage(emitter);
    const w = graph.createWorker({ projectId: "P", role: "r" });
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    const RealDate = Date;
    // freeze ISO timestamps too: new Date() is what WorkGraph stamps with
    globalThis.Date = class extends RealDate {
      constructor(...args: unknown[]) {
        super(...((args.length ? args : [1_700_000_000_000]) as [number]));
      }
    } as DateConstructor;
    try {
      for (const st of ["RUNNING", "BLOCKED", "BLOCKED", "RUNNING", "BLOCKED"] as const)
        graph.setWorkerStatus(w.id, st);
      graph.complete(w.id);
      graph.cancel(w.id);
      graph.complete(w.id);
    } finally {
      globalThis.Date = RealDate;
      Date.now = realNow;
    }
    const events = await lineageEvents(envStore, emitter);
    assert.deepEqual(
      stateEvents(events).map((s) => s[1]),
      ["running", "blocked", "running", "blocked", "done"],
    );
    assert.equal(new Set(events.filter((e) => e.event_type === "node.state").map((e) => e.event_id)).size, 5);
  });
});

describe("lineage: id and label bounds", () => {
  it("rejects control characters, bounds long ids with a hash, cleans labels", async () => {
    const { lineageNodeId } = await import("../../src/runtime/herdr/lineage.ts");
    assert.equal(lineageNodeId("agent", "a\nb"), undefined);
    assert.equal(lineageNodeId("agent", "a\u0000"), undefined);
    const long = "x".repeat(500);
    const id = lineageNodeId("agent", long)!;
    assert.ok(id.length <= "agent:".length + 200);
    assert.notEqual(id, lineageNodeId("agent", `${long}y`), "distinct long ids stay distinct");
    const { store, emitter } = rig();
    emitter.nodeUpsert("agent:a", { label: `bad\u0007label${"z".repeat(400)}` }, "t");
    emitter.nodeUpsert(`agent:${"q".repeat(300)}`, {}, "t");
    await emitter.idle();
    const pending = await store.outbox.pending();
    assert.equal(pending.length, 1, "an over-long raw node id is refused");
    const label = String(pending[0]?.payload.label);
    assert.ok(label.length <= 200 && [...label].every((c) => c.charCodeAt(0) > 31));
  });
});

describe("lineage: off and failure isolation", () => {
  it("sink errors (sync throw and rejection) never reach the worker path", async () => {
    for (const sink of [
      {
        stage(): Promise<unknown> {
          throw new Error("sync boom");
        },
      },
      { stage: () => Promise.reject(new Error("async boom")) },
    ]) {
      const seen: unknown[] = [];
      const emitter = new LineageEmitter({ sink, source: "pi-x-00000001", onError: (e) => seen.push(e) });
      const graph = WorkGraph.create(JsonlEventStore.inMemory());
      graph.setLineage(emitter);
      const attempt = attemptRig(emitter);
      assert.doesNotThrow(() => {
        const p = graph.createWorker({ projectId: "P", role: "r" });
        graph.createWorker({ projectId: "P", role: "r", parentWorkerId: p.id });
        graph.setWorkerStatus(p.id, "RUNNING");
        attempt.state("done");
      });
      await emitter.idle();
      assert.ok(seen.length > 0);
      assert.equal(emitter.stats().errors, seen.length);
    }
    // a throwing error hook is contained too
    const emitter = new LineageEmitter({
      sink: { stage: () => Promise.reject(new Error("x")) },
      source: "pi-x-00000001",
      onError: () => {
        throw new Error("hook");
      },
    });
    emitter.nodeUpsert("agent:a", {}, "t");
    await emitter.idle();
  });

  it("a v1-only ingest (no envelope store) yields no emitter", async () => {
    const { ControlPlaneIngest } = await import("../../src/runtime/herdr/ControlPlaneIngest.ts");
    const ingest = new ControlPlaneIngest({ url: "http://127.0.0.1:9", fetch: async () => new Response("{}") });
    assert.equal(createLineageEmitter({ ingest }), null);
  });
});

class FakeCli implements HerdrCli {
  async status(): Promise<HerdrStatus> {
    return { ok: true, serverVersion: "0.9.1", protocol: 22 };
  }
  async listAgents(): Promise<HerdrAgent[]> {
    return [];
  }
  async getAgent(): Promise<HerdrAgent | null> {
    return null;
  }
  async readAgent(): Promise<string> {
    return "";
  }
  async prompt(): Promise<void> {}
  waitStatus: HerdrAgent["agent_status"] = "done";
  waitThrows = false;
  async wait(target: string): Promise<HerdrAgent> {
    if (this.waitThrows) throw new Error("wait timed out");
    return {
      agent_status: this.waitStatus,
      cwd: "/tmp",
      pane_id: target,
      workspace_id: "w",
      revision: 1,
      state_change_seq: 1,
    };
  }
  async startAgent(): Promise<void> {}
  async sendKeys(): Promise<void> {}
  async closePane(): Promise<void> {}
  async createWorkspace(repo: string) {
    return { workspaceId: "w", paneId: "w:p1", path: repo };
  }
  async createWorktree(repo: string) {
    return { workspaceId: "w", paneId: "w:p1", path: repo };
  }
}

describe("lineage: tab and pane surfaces", () => {
  it("a top-level worker is a tab and a helper a pane, open on start and closed on terminate, without touching the agent", async () => {
    const { store: envStore, emitter } = rig();
    const rt = new HerdrAgentRuntime({ cli: new FakeCli(), lineage: emitter });
    const lead = await rt.create({ role: "lead", objective: "o" });
    await rt.start(lead);
    const child = await rt.create({ role: "helper", objective: "o", parentRuntimeId: lead });
    await rt.start(child);
    await rt.terminate(child);
    const events = await lineageEvents(envStore, emitter);
    const opened = events.filter(
      (e) => e.event_type === "node.upsert" && /^(tab|pane):/.test(String(e.payload.node_id)),
    );
    assert.deepEqual(
      opened.map((e) => [e.payload.node_id, e.payload.state, (e.payload.attrs as { agent_id: string }).agent_id]),
      [
        [`tab:${lead}`, "open", `agent:${lead}`],
        [`pane:${child}`, "open", `agent:${child}`],
      ],
    );
    const closed = events.filter(
      (e) => e.event_type === "node.state" && /^(tab|pane):/.test(String(e.payload.node_id)),
    );
    assert.deepEqual(
      closed.map((e) => [e.payload.node_id, e.payload.state]),
      [[`pane:${child}`, "closed"]],
    );
    assert.ok(
      !events.some((e) => e.event_type === "node.state" && e.payload.node_id === `agent:${child}`),
      "a surface close never changes the agent",
    );
  });
});

describe("lineage: removing a bound edge", () => {
  it("a validated edge can be withdrawn without restating its commit (a wildcard removal), but only with a reason", async () => {
    const { store: envStore, emitter } = rig();
    emitter.edgeRemove("validated", "gate:g1", `pr:github.com/a/b#1`, "upstream changed", "t1");
    emitter.edgeRemove("validated", "gate:g1", `pr:github.com/a/b#1`, "  ", "t2");
    const events = (await lineageEvents(envStore, emitter)).filter((e) => e.event_type === "edge.remove");
    assert.equal(events.length, 1, "no reason, no removal");
    assert.equal(events[0]?.payload.reason, "upstream changed");
    assert.equal((events[0]?.payload as { attrs?: unknown }).attrs, undefined);
  });
});
