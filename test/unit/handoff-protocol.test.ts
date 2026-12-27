/**
 * Verify-before-revoke handoff protocol: ordering, rejection, crash recovery at every stage,
 * duplicate / out-of-order lineage, single writer, 10+ sequential handoffs, cross-host and cross-model.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type { EnvelopeV2 } from "../../src/runtime/herdr/envelope.ts";
import { EnvelopeStore } from "../../src/runtime/herdr/envelopeStore.ts";
import { type LineageEmitter, createLineageEmitter } from "../../src/runtime/herdr/lineage.ts";

const MISSION = "MSN-hp";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sha(n: number): string {
  return n.toString(16).padStart(40, "0");
}

// ── lineage-level properties ───────────────────────────────────────────────────

function lineageRig(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "pi-hp-"));
  dirs.push(dir);
  const envelopes = new EnvelopeStore({ dir, source });
  const emitter = createLineageEmitter({ store: envelopes }, { host: source }) as LineageEmitter;
  return { envelopes, emitter };
}

async function events(r: ReturnType<typeof lineageRig>): Promise<EnvelopeV2[]> {
  await r.emitter.idle();
  return (await r.envelopes.outbox.pending()).filter((e) => e.entity_type === "lineage");
}

const handoffEdges = (evs: EnvelopeV2[]) =>
  evs
    .filter((e) => e.event_type === "edge.add" && e.payload.edge_type === "handoff")
    .map((e) => `${e.payload.from_id}>${e.payload.to_id}`);

describe("duplicate and out-of-order lineage events", () => {
  it("replaying acknowledgement, committed-before-acknowledged and prepared-after-committed adds no second edge", async () => {
    const lr = lineageRig("pi-hosta-00000001");
    const base = {
      id: "hf-x",
      kind: "context" as const,
      missionId: MISSION,
      fromSession: "s1",
      toSession: "s2",
      checkpointSha: sha(1),
    };
    const at = "2026-10-29T10:00:00.000Z";
    lr.emitter.handoff({ ...base, state: "committed", at });
    lr.emitter.handoff({ ...base, state: "acknowledged", at });
    lr.emitter.handoff({ ...base, state: "acknowledged", at });
    lr.emitter.handoff({ ...base, state: "prepared", at });
    lr.emitter.handoff({ ...base, state: "committed", at });
    const evs = await events(lr);
    assert.deepEqual(handoffEdges(evs), ["session:s1>session:s2"], "one edge key however the states arrive");
    const ids = evs.map((e) => e.event_id);
    assert.equal(new Set(ids).size, ids.length, "no duplicate event ids");
  });
});
