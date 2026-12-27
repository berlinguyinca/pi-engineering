import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { fetchGatewayModels, observedGatewayCapacity } from "../../src/models/gatewayCatalog.ts";
import { ModelHealthProvider } from "../../src/models/health.ts";

async function gateway(capacity: number) {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({ data: [{ id: "shared-model", ctx_per_request: 8192, active_limit: capacity, slots: 8 }] }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("catalogue observations remain scoped to the provider and endpoint even for identical model IDs", async () => {
  const a = await gateway(2);
  const b = await gateway(8);
  try {
    await fetchGatewayModels({ baseUrl: a.baseUrl, providerId: "capacity-a" });
    await new ModelHealthProvider({ baseUrl: b.baseUrl, providerId: "capacity-b" }).refresh();
    assert.equal(observedGatewayCapacity({ provider: "capacity-a", baseUrl: a.baseUrl, modelId: "shared-model" }), 2);
    assert.equal(observedGatewayCapacity({ provider: "capacity-b", baseUrl: b.baseUrl, modelId: "shared-model" }), 8);
    assert.equal(
      observedGatewayCapacity({ provider: "capacity-a", baseUrl: b.baseUrl, modelId: "shared-model" }),
      undefined,
    );
    assert.equal(observedGatewayCapacity({ provider: "unknown-provider", modelId: "shared-model" }), undefined);
    assert.equal(
      observedGatewayCapacity(),
      undefined,
      "an unidentified task must not consume the last provider's maximum",
    );
    await fetchGatewayModels({ baseUrl: b.baseUrl, providerId: "capacity-a" });
    assert.equal(
      observedGatewayCapacity({ provider: "capacity-a", modelId: "shared-model" }),
      undefined,
      "a provider seen at multiple endpoints requires the actual endpoint",
    );
    assert.equal(observedGatewayCapacity({ provider: "capacity-a", baseUrl: a.baseUrl, modelId: "shared-model" }), 2);
  } finally {
    await a.close();
    await b.close();
  }
});
