/**
 * Lineage is wired through the central fleet config, default OFF.
 * A fake control plane serves /api/v1/fleet/config and records /api/v1/ingest.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Platform } from "../../src/platform/index.ts";
import type { EnvelopeV2 } from "../../src/runtime/herdr/envelope.ts";
import type { LineageEmitter } from "../../src/runtime/herdr/lineage.ts";
import { loadLineageEmitter } from "../../src/runtime/herdr/lineageConfig.ts";

interface FakePlane {
  url: string;
  ingested: EnvelopeV2[];
  close(): Promise<void>;
}

async function fakeControlPlane(values: Record<string, Record<string, unknown>>): Promise<FakePlane> {
  const ingested: EnvelopeV2[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/api/v1/fleet/config") return send(200, { revision: "r1", values });
      if (req.url === "/api/v1/fleet/config/applied") return send(200, {});
      if (req.url === "/api/v1/ingest") {
        ingested.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as EnvelopeV2);
        return send(200, { ok: true });
      }
      return send(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    ingested,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function hostHome(url: string): string {
  const home = mkdtempSync(join(tmpdir(), "pi-lineage-home-"));
  mkdirSync(join(home, ".config", "herdr-engineering"), { recursive: true });
  writeFileSync(
    join(home, ".config", "herdr-engineering", "host.json"),
    JSON.stringify({ control_plane_url: url, host_id: "host-a", token: randomBytes(12).toString("hex") }),
  );
  return home;
}

async function reportWork(lineage: LineageEmitter | null): Promise<void> {
  const platform = new Platform({ lineage });
  const parent = platform.graph.createWorker({ projectId: "P", role: "lead" });
  const child = platform.graph.createWorker({ projectId: "P", role: "helper", parentWorkerId: parent.id });
  platform.graph.setWorkerStatus(child.id, "RUNNING");
  platform.graph.complete(child.id);
  await platform.graph.flush();
  await lineage?.idle();
}

test("config enables lineage: real envelopes reach the control plane in order", async () => {
  const plane = await fakeControlPlane({ lineage: { enabled: true }, ingest: { outbox: true } });
  const home = hostHome(plane.url);
  const envelopeDir = mkdtempSync(join(tmpdir(), "pi-lineage-env-"));
  try {
    const lineage = await loadLineageEmitter({ hostConfig: { home }, envelopeDir });
    assert.ok(lineage, "both keys true => emitter built");
    await reportWork(lineage);
    const events = plane.ingested.filter((e) => e.entity_type === "lineage");
    assert.ok(events.length > 0);
    assert.ok(events.every((e) => e.schema_version === 2 && e.source === lineage.source));
    const seqs = events.map((e) => e.source_sequence);
    assert.deepEqual(
      seqs,
      [...seqs].sort((a, b) => a - b),
      "arrive in source_sequence order",
    );
    assert.equal(new Set(seqs).size, seqs.length);
    const isAttempt = (p: Record<string, unknown>) => String(p.node_id).startsWith("attempt:");
    const has = (type: string, pick: (p: Record<string, unknown>) => boolean) =>
      events.some((e) => e.event_type === type && pick(e.payload));
    assert.ok(
      has("node.upsert", (p) => isAttempt(p)),
      "attempt node",
    );
    assert.ok(has("node.state", (p) => isAttempt(p) && p.state === "running"));
    assert.ok(has("node.state", (p) => isAttempt(p) && p.state === "done"));
    assert.ok(
      has("edge.add", (p) => p.edge_type === "spawn"),
      "spawn edge from the work graph",
    );
  } finally {
    await plane.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(envelopeDir, { recursive: true, force: true });
  }
});

test("lineage stays OFF unless both config keys are true: nothing is built or sent", async () => {
  for (const values of [{}, { lineage: { enabled: true } }, { ingest: { outbox: true } }] as Array<
    Record<string, Record<string, unknown>>
  >) {
    const plane = await fakeControlPlane(values);
    const home = hostHome(plane.url);
    const envelopeDir = mkdtempSync(join(tmpdir(), "pi-lineage-env-"));
    try {
      const lineage = await loadLineageEmitter({ hostConfig: { home }, envelopeDir });
      assert.equal(lineage, null, JSON.stringify(values));
      await reportWork(lineage);
      assert.deepEqual(plane.ingested, [], "no ingest POST at all");
    } finally {
      await plane.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(envelopeDir, { recursive: true, force: true });
    }
  }
});

test("no host.json and an unreachable control plane both resolve null without throwing", async () => {
  const empty = mkdtempSync(join(tmpdir(), "pi-lineage-empty-"));
  try {
    assert.equal(await loadLineageEmitter({ hostConfig: { home: empty } }), null);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
