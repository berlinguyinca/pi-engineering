import assert from "node:assert/strict";
import { test } from "node:test";
import { maintenanceHandler } from "../../src/sessionControl/runtimeMaintenance.ts";

const sha = "a".repeat(40);
const runtime = {
  hostCommit: sha,
  commit: sha,
  generation: 2,
  capabilities: ["runtime.describe", "runtime.reload"],
  pending: false,
};
const request = {
  operationId: "resume-1",
  action: "resume" as const,
  expectedInstanceId: "instance",
  expectedCommit: sha,
  missionId: "MSN-owned",
  expectedRevision: 3,
  expectedResumptionGeneration: 0,
};

test("an unavailable host and a busy drain cannot be presented as an activated runtime", async () => {
  const absent = maintenanceHandler({
    getHost: () => undefined,
    getRuntime: async () => null,
  });
  await assert.rejects(absent({ ...request, action: "describe" }), /host_maintenance_unavailable/);
  const busy = maintenanceHandler({
    getHost: () => ({ describe: async () => runtime, reload: async () => ({ ok: true, commit: sha, generation: 3 }) }),
    getRuntime: async () => ({
      prepareForMaintenance: async () => ({ status: "busy", reason: "integration in flight" }),
    }),
  });
  const result = await busy({ ...request, action: "prepare" });
  assert.equal(result.status, "skipped");
  assert.equal(result.result?.status, "busy");
});

test("failed activation releases the old dispatch gate", async () => {
  let released = 0;
  const handler = maintenanceHandler({
    getHost: () => ({
      describe: async () => runtime,
      reload: async () => ({ ok: false, commit: sha, generation: 2, error: "safe point expired" }),
    }),
    getRuntime: async () => ({
      endMaintenance: () => {
        released++;
      },
    }),
  });
  assert.equal((await handler({ ...request, action: "reload" })).status, "failed");
  assert.equal(released, 1);
});

test("a timed-out drain releases dispatch gating", async () => {
  let released = 0;
  const handler = maintenanceHandler({
    getHost: () => ({ describe: async () => runtime, reload: async () => ({ ok: true, commit: sha, generation: 3 }) }),
    getRuntime: async () => ({
      prepareForMaintenance: async () => ({ status: "busy", reason: "worker cancellation still settling" }),
      endMaintenance: () => {
        released++;
      },
    }),
  });
  assert.equal((await handler({ ...request, action: "prepare" })).status, "skipped");
  assert.equal(released, 1);
});

test("a request to resume a mission is refused: no session has one", async () => {
  const handler = maintenanceHandler({
    getHost: () => ({ describe: async () => runtime, reload: async () => ({ ok: true, commit: sha, generation: 3 }) }),
    getRuntime: async () => ({}),
  });
  await assert.rejects(handler(request), /mission_not_owned_by_session/);
});

test("a selected model is parsed strictly", async () => {
  const { parseMaintenanceRequest } = await import("../../src/sessionControl/maintenance.ts");
  const selectedModel = { provider: "gateway", id: "healthy" };
  assert.deepEqual(parseMaintenanceRequest({ ...request, selectedModel }).selectedModel, selectedModel);
  for (const invalid of [null, {}, { provider: "gateway", id: "" }, { ...selectedModel, apiKey: "secret" }])
    assert.throws(() => parseMaintenanceRequest({ ...request, selectedModel: invalid }), /selected_model/);
  assert.throws(() => parseMaintenanceRequest({ ...request, action: "describe", selectedModel }), /selected_model/);
});
