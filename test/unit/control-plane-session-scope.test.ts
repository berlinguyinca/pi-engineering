import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ControlPlaneIngest } from "../../src/runtime/herdr/ControlPlaneIngest.ts";
import { EnvelopeStore } from "../../src/runtime/herdr/envelopeStore.ts";
import { createIngestFromConnection } from "../../src/runtime/herdr/herdrConnection.ts";
import { SessionScopeRegistry } from "../../src/runtime/herdr/sessionScope.ts";

interface Sent {
  [k: string]: unknown;
}
const capture = (sent: Sent[]) =>
  (async (_u: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)) as Sent);
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
const payloadOf = (b: Sent) => b.payload as Record<string, unknown>;

describe("SessionScopeRegistry", () => {
  it("resolves explicit > session > default, field by field", () => {
    const r = new SessionScopeRegistry({ workspaceId: "yaml-ws", agentInstanceId: "pi-1" });
    r.bindSession("s1", { agentInstanceId: "worker-1" });
    assert.deepEqual(r.resolve("s1"), { workspaceId: "yaml-ws", agentInstanceId: "worker-1" });
    assert.equal(r.resolve("s2").agentInstanceId, "pi-1");
    assert.equal(r.resolve(undefined).workspaceId, "yaml-ws");
    assert.equal(r.resolve("s1", { workspaceId: "ws-x" }).workspaceId, "ws-x");
  });

  it("drops malformed ids instead of repairing them, and unbinding falls back", () => {
    const r = new SessionScopeRegistry({ workspaceId: "yaml-ws" });
    r.bindSession("s1", { workspaceId: "bad id with spaces", agentInstanceId: "a/../b" });
    assert.deepEqual(r.resolve("s1"), { workspaceId: "yaml-ws" });
    r.bindSession("s1", { workspaceId: "ws-s" });
    r.unbindSession("s1");
    assert.equal(r.resolve("s1").workspaceId, "yaml-ws");
  });
});

describe("ControlPlaneIngest session scope", () => {
  it("v1 mode: each session is tagged with its own binding over the default", async () => {
    const sent: Sent[] = [];
    const ingest = new ControlPlaneIngest({
      url: "http://127.0.0.1:1",
      fetch: capture(sent),
      defaultScope: { workspaceId: "ws-1", agentInstanceId: "pi-laptop" },
    });
    ingest.scopes.bindSession("sB", { agentInstanceId: "worker-b" });
    await ingest.session("sA", "session.started", {});
    await ingest.session("sB", "session.updated", {});
    assert.deepEqual(
      sent.map(payloadOf).map((p) => [p.workspace_id, p.agent_instance_id]),
      [
        ["ws-1", "pi-laptop"],
        ["ws-1", "worker-b"],
      ],
    );
  });

  it("envelope mode: workspace_id and agent_instance_id become envelope fields", async () => {
    const sent: Sent[] = [];
    const dir = mkdtempSync(join(tmpdir(), "scope-"));
    const ingest = new ControlPlaneIngest({
      url: "http://127.0.0.1:1",
      fetch: capture(sent),
      envelopeStore: new EnvelopeStore({ dir }),
      defaultScope: { agentInstanceId: "pi-1" },
    });
    ingest.scopes.bindSession("s1", { workspaceId: "ws-s", agentInstanceId: "w1" });
    await ingest.session("s1", "session.started", {});
    const env = sent.find((b) => b.entity_type === "session");
    assert.ok(env);
    assert.equal(env.workspace_id, "ws-s");
    assert.equal(env.agent_instance_id, "w1");
    assert.equal(env.schema_version, 2);
    assert.ok(!("room_id" in env));
  });

  it("with no scope configured nothing is added (standalone shape unchanged)", async () => {
    const sent: Sent[] = [];
    const ingest = new ControlPlaneIngest({ url: "http://127.0.0.1:1", fetch: capture(sent) });
    await ingest.session("s1", "session.started", {});
    const p = payloadOf(sent.find((b) => b.entity_type === "session") as Sent);
    for (const k of ["room_id", "workspace_id", "agent_instance_id"]) assert.ok(!(k in p), k);
  });

  it("stays fire-and-forget: an unreachable control plane resolves false and never throws", async () => {
    const ingest = new ControlPlaneIngest({
      url: "http://127.0.0.1:1",
      fetch: (async () => {
        throw new Error("down");
      }) as unknown as typeof fetch,
      defaultScope: { workspaceId: "w" },
    });
    assert.equal(await ingest.session("s", "session.started", {}), false);
  });

  it("the YAML herdr block is the default scope of an ingest built from it", async () => {
    const sent: Sent[] = [];
    const ingest = createIngestFromConnection(
      { baseUrl: "http://127.0.0.1:1", roomId: "yaml-room", workspaceId: "ws-1", instanceId: "pi-laptop" },
      "h1",
      { fetch: capture(sent) },
    );
    await ingest.session("s1", "session.started", {});
    const p = payloadOf(sent.find((b) => b.entity_type === "session") as Sent);
    assert.deepEqual([p.room_id, p.workspace_id, p.agent_instance_id], [undefined, "ws-1", "pi-laptop"]);
  });
});
