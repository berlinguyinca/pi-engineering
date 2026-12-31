/**
 * Herdr has no missions: no lineage event names one, and what an earlier Pi left behind (event ids already sent with
 * other content, outbox rows that still carry mission data) never blocks later events.
 */

import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { emitLinkCorrection, emitLinkRecorded } from "../../src/github/lineage.ts";
import type { GithubLinkRecord } from "../../src/github/types.ts";
import { ControlPlaneIngest } from "../../src/runtime/herdr/ControlPlaneIngest.ts";
import type { EnvelopeDraft } from "../../src/runtime/herdr/envelope.ts";
import { EnvelopeStore } from "../../src/runtime/herdr/envelopeStore.ts";
import { createLineageEmitter } from "../../src/runtime/herdr/lineage.ts";
import { driveEveryTransition } from "../support/noMissions.ts";

type Rec = Record<string, any>;
const SOURCE = "pi-h-00000009";
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "pi-no-mission-lin-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Herdr's admission rule for a known event id: the same content is a duplicate, other content is a 409.
let server: ReturnType<typeof createServer>;
let url = "";
const stored = new Map<string, string>();
const received: Rec[] = [];
let refuseMissions = false;

function handle(req: IncomingMessage, res: ServerResponse): void {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    const e = JSON.parse(raw) as Rec;
    received.push(e);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (refuseMissions && raw.includes("mission")) return json(422, { error: "retired node type" });
    const known = stored.get(e.event_id);
    if (known !== undefined && known !== raw) {
      return json(409, { error: `event_id '${e.event_id}' already stored with different content`, reason: "conflict" });
    }
    stored.set(e.event_id, raw);
    json(200, { ok: true });
  });
}

before(async () => {
  server = createServer(handle);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => {
  stored.clear();
  received.length = 0;
  refuseMissions = false;
});

function pipe(dir: string) {
  const store = new EnvelopeStore({ dir, source: SOURCE });
  const ingest = new ControlPlaneIngest({ url, host: { hostId: "h" }, envelopeStore: store });
  return { store, ingest };
}

const draft = (event_id: string, extra: Partial<Rec> = {}): EnvelopeDraft =>
  ({
    event_id,
    occurred_at: "2026-12-30T10:00:00Z",
    entity_type: "lineage",
    entity_id: "plan:W1/1",
    event_type: "node.upsert",
    payload: { node_type: "plan", node_id: "plan:W1/1" },
    ...extra,
  }) as EnvelopeDraft;

describe("no lineage event names a mission", () => {
  it("handoff, checkpoint and worker events carry no mission_id, even when a caller still has one", async () => {
    const store = new EnvelopeStore({ dir: tmp(), source: SOURCE });
    const lineage = createLineageEmitter({ store })!;
    driveEveryTransition(lineage);
    await lineage.idle();
    const events = await store.outbox.pending();
    assert.ok(events.length > 5);
    assert.ok(!JSON.stringify(events).includes("mission"), JSON.stringify(events));
  });

  it("a link whose subject is a mission yields the target node and no mission node or edge", async () => {
    const store = new EnvelopeStore({ dir: tmp(), source: SOURCE });
    const lineage = createLineageEmitter({ store })!;
    const link = {
      linkId: "ghl_1",
      missionId: "MSN-gh",
      subject: { kind: "mission", id: "MSN-gh" },
      target: "issue:github.com/a/b#1",
      targetKind: "issue",
      provenance: "text",
      source: "goal",
      observed: { state: "open" },
      status: "active",
    } as unknown as GithubLinkRecord;
    emitLinkRecorded(lineage, link);
    emitLinkCorrection(lineage, link, { ...link, status: "removed" } as GithubLinkRecord, "gone from the body");
    await lineage.idle();
    const events = await store.outbox.pending();
    assert.deepEqual(
      events.map((e) => [e.event_type, e.payload.node_id]),
      [["node.upsert", link.target]],
    );
    assert.ok(!JSON.stringify(events).includes("mission"));
  });
});

describe("upgrading from a Pi that sent missions", () => {
  const old = draft("plan-W1-node", { mission_id: "W1" });

  it("an event id the outbox still remembers is not sent again", async () => {
    const { ingest } = pipe(tmp());
    assert.equal(await ingest.emitDraft(old), true);
    assert.equal(await ingest.emitDraft(draft("plan-W1-node")), true);
    assert.equal(received.length, 1);
  });

  it("a forgotten event id with new content is refused, dead-lettered, and later events still arrive", async () => {
    const dir = tmp();
    const first = pipe(dir);
    assert.equal(await first.ingest.emitDraft(old), true);
    rmSync(first.store.outbox.file); // what compaction leaves behind: no memory of delivered ids
    const next = pipe(dir);
    assert.equal(await next.ingest.emitDraft(draft("plan-W1-node", { payload: { node_id: "plan:W1/1" } })), false);
    assert.equal(await next.ingest.emitDraft(draft("plan-W1-next")), true);
    assert.equal(next.ingest.rejected, 1);
    assert.equal(next.ingest.conflictDeadLettered, 1);
    assert.deepEqual(await next.store.outbox.pending(), []);
    assert.match(readFileSync(next.store.outbox.deadLetterFile, "utf8"), /"http_status":409.*plan-W1-node/);
  });

  for (const refuse of [false, true]) {
    it(`an old pending row with mission data is ${refuse ? "dead-lettered" : "delivered"} and the queue goes on`, async () => {
      refuseMissions = refuse;
      const dir = tmp();
      const { store, ingest } = pipe(dir);
      const envelope = {
        ...old,
        schema_version: 2,
        source: SOURCE,
        source_sequence: 1,
        occurred_at: "2026-12-30T10:00:00.000Z",
        mission_id: "W1",
        visibility_scope: "mission",
        evidence_refs: [],
        payload: { node_type: "mission", node_id: "mission:W1" },
      };
      appendFileSync(store.outbox.file, `${JSON.stringify({ t: "event", envelope })}\n`);
      assert.equal(await ingest.emitDraft(draft("plan-W1-next")), true);
      assert.deepEqual(await store.outbox.pending(), []);
      assert.equal(ingest.rejected, refuse ? 1 : 0);
      assert.deepEqual(
        received.map((e) => e.event_id),
        ["plan-W1-node", "plan-W1-next"],
      );
      assert.equal(received[0]?.visibility_scope, "mission", "a persisted row is sent as it was written");
    });
  }
});
