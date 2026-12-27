import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { operatorModels } from "../../src/capability/registryCandidates.ts";
import { PiWorkerExecutor } from "../../src/workers/PiWorkerExecutor.ts";
import { startGatewayServer } from "../support/gatewayServer.ts";

const model = (provider: string, id: string) => ({ provider, id });

test("an unrouted worker stays inside the operator's enabled models and prefers their default", () => {
  const available = [model("other", "first"), model("gw", "a"), model("gw", "b")];
  const keys = (settings: Parameters<typeof operatorModels>[1]) =>
    operatorModels(available, settings).map((m) => `${m.provider}/${m.id}`);
  assert.deepEqual(keys({ enabled: ["gw/*"], defaultProvider: "gw", defaultModel: "b" }), ["gw/b", "gw/a"]);
  assert.deepEqual(keys({ enabled: ["gw/*"] }), ["gw/a", "gw/b"]);
  assert.deepEqual(keys({}), ["other/first", "gw/a", "gw/b"]);
  assert.deepEqual(keys({ enabled: ["gone/*"] }), ["other/first", "gw/a", "gw/b"], "nothing enabled is available");
});

test("a worker without a model calls the enabled provider, not the first one with credentials", async () => {
  const asked: string[] = [];
  const stop = new AbortController();
  const server = async (name: string) =>
    startGatewayServer({
      models: [{ id: "m", x_context_window: 131072 }],
      respond: () => {
        asked.push(name);
        stop.abort(); // which provider was called is all this test needs
        return { content: "done" };
      },
    });
  const other = await server("other");
  const wanted = await server("wanted");
  const root = await mkdtemp(join(tmpdir(), "worker-default-model-"));
  try {
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    const provider = (baseUrl: string) => ({
      baseUrl,
      api: "openai-completions",
      apiKey: "k",
      models: [{ id: "m", contextWindow: 131072, maxTokens: 4096 }],
    });
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({ providers: { other: provider(other.baseUrl), wanted: provider(wanted.baseUrl) } }),
    );
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ enabledModels: ["wanted/*"] }));
    const worker = new PiWorkerExecutor({ agentDir });
    await worker.run({ role: "scout", task: "look around", tools: [], cwd: root, signal: stop.signal });
    assert.ok(asked.length > 0, "a model was called");
    assert.deepEqual([...new Set(asked)], ["wanted"]);
  } finally {
    await other.close();
    await wanted.close();
    await rm(root, { recursive: true, force: true });
  }
});
