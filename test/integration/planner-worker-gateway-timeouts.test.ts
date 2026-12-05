/**
 * A planner/worker chat completion is non-streaming: the gateway may hold the
 * response headers for as long as admission plus generation take. Node's
 * global fetch would cut that off after undici's default 300 s headers/body
 * timeouts, a fixed wall clock the mission cannot opt out of. Completions
 * therefore must not ride the global fetch dispatcher at all: the transport
 * is node:http(s), and only the caller's `timeoutMs` or `signal` ends it.
 *
 * The invariant is proven directly — a completion against a real local
 * gateway that answers after 1.5 s must never touch `globalThis.fetch`.
 * (Older Node releases let a test shrink the fetch dispatcher's timeouts;
 * Node 26's fetch keeps its dispatcher internal and never consults the
 * `undici.globalDispatcher.*` symbols, so that knob is gone.)
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chatCompletion } from "../../src/plannerWorker/gateway.ts";
import { type GatewayServer, startGatewayServer } from "../support/gatewayServer.ts";

let server: GatewayServer;

before(async () => {
  server = await startGatewayServer({
    models: [{ id: "slow" }],
    respond: async () => {
      await new Promise((r) => setTimeout(r, 1_500));
      return { content: "finally" };
    },
  });
});

after(async () => {
  await server.close();
});

test("a completion against a slow gateway completes without riding the global fetch dispatcher", async () => {
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
    fetchCalls++;
    return realFetch(...args);
  }) as typeof fetch;
  try {
    const out = await chatCompletion({ baseUrl: server.baseUrl }, { model: "slow", system: "s", user: "u" });
    assert.equal(out.ok, true, out.ok ? "" : out.message);
    assert.equal(out.ok && out.content, "finally");
    assert.equal(fetchCalls, 0, "the completion must not ride the global fetch dispatcher");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the caller's signal still ends a completion", async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const started = Date.now();
  const out = await chatCompletion(
    { baseUrl: server.baseUrl },
    { model: "slow", system: "s", user: "u", signal: ac.signal },
  );
  assert.equal(out.ok, false);
  assert.ok(Date.now() - started < 1_400, "aborted before the gateway answered");
});
