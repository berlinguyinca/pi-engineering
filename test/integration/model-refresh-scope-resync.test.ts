import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ScopedModel } from "@earendil-works/pi-coding-agent";
import extension from "../../extensions/index.ts";

type ScopeModel = ScopedModel["model"];
const model = (provider: string, id: string): ScopeModel => ({ provider, id }) as ScopeModel;

/**
 * `/model-refresh` against a real local gateway: after it saves models.json the
 * running session's scope (resolved once at startup from `enabledModels`) must
 * already contain the new model when `ctx.reload()` is called.
 */
test("/model-refresh brings the new model into the live session scope before reload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-scope-resync-"));
  const previousAgentDir = process.env.PI_AGENT_DIR;
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify(
        req.method === "POST"
          ? { choices: [{ message: { content: "OK" } }] }
          : { data: [{ id: "qwen4", ctx_per_request: 16_384 }] },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({ providers: { local: { baseUrl, apiKey: "test", models: [] } } }),
    );
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ defaultProvider: "local", defaultModel: "gone", enabledModels: ["local/*", "nowhere/*"] }),
    );
    process.env.PI_AGENT_DIR = dir;
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
    extension({
      registerCommand: (id: string, command: any) => commands.set(id, command),
      registerTool: () => {},
      on: () => {},
    } as unknown as ExtensionAPI);

    // What the session holds from startup, and what the registry serves once refreshed.
    const scopedModels: ScopedModel[] = [{ model: model("local", "old") }];
    let registryRefreshed = false;
    let scopeAtReload: string[] = [];
    const notices: string[] = [];
    const ctx = {
      model: { provider: "local" },
      cwd: dir,
      scopedModels,
      modelRegistry: {
        getProviderAuthStatus: () => ({ configured: true }),
        getProviderAuth: async () => ({ auth: { apiKey: "test" } }),
        refresh: async () => {
          registryRefreshed = true;
          return {};
        },
        getAvailable: () => (registryRefreshed ? [model("local", "old"), model("local", "qwen4")] : []),
      },
      ui: { notify: (text: string) => notices.push(text), setStatus: () => {}, setWidget: () => {} },
      reload: async () => {
        scopeAtReload = scopedModels.map((s) => `${s.model.provider}/${s.model.id}`);
      },
    } as unknown as ExtensionCommandContext;

    const command = commands.get("model-refresh");
    assert.ok(command);
    await command.handler("", ctx);

    assert.equal(registryRefreshed, true);
    assert.deepEqual(scopeAtReload, ["local/old", "local/qwen4"]);
    const text = notices.join("\n");
    assert.match(text, /Model scope updated: 1 added/);
    assert.match(text, /enabledModels entry matches no model: nowhere\/\*/);
    assert.match(text, /defaultModel local\/gone is not served/);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = previousAgentDir;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
