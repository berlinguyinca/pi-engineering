/**
 * Gateway-only provider policy, against real files and a real local HTTP server
 * standing in for the gateway (its host, 127.0.0.1, is the allowlisted one; the
 * rogue provider uses `localhost`, a different host name for the same machine).
 */

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ALLOWED_PROVIDER_HOSTS_ENV,
  DEFAULT_ALLOWED_PROVIDER_HOSTS,
  planProviderPolicy,
  resolveProviderPolicy,
} from "../../src/models/providerPolicy.ts";
import { refreshConfiguredProviders } from "../../src/models/refresh.ts";

const SECRET = "sk-do-not-echo-me";

test("default policy allows only the metabolomics gateway", () => {
  assert.deepEqual([...DEFAULT_ALLOWED_PROVIDER_HOSTS], ["llm.metabolomics.us"]);
  assert.deepEqual(resolveProviderPolicy({}).allowedHosts, ["llm.metabolomics.us"]);
  assert.deepEqual(resolveProviderPolicy({ [ALLOWED_PROVIDER_HOSTS_ENV]: " A.example , b.example " }).allowedHosts, [
    "a.example",
    "b.example",
  ]);
});

test("planProviderPolicy flags other hosts, missing and invalid URLs, and reports hosts only", () => {
  const config = {
    providers: {
      metabolomics: { baseUrl: "https://LLM.metabolomics.us/v1", models: [] },
      "paiton-local": { baseUrl: `http://user:${SECRET}@10.0.0.5:8000/v1?key=${SECRET}`, models: [] },
      builtin: { models: [] },
      broken: { baseUrl: "not a url" },
    },
    extra: { keep: true },
  };
  const plan = planProviderPolicy(config, resolveProviderPolicy({}));
  assert.deepEqual(Object.keys(plan.next.providers ?? {}), ["metabolomics"]);
  assert.deepEqual(plan.next.extra, { keep: true });
  assert.deepEqual(
    plan.violations.map((v) => v.providerId),
    ["paiton-local", "builtin", "broken"],
  );
  assert.ok(!JSON.stringify(plan.violations).includes(SECRET));
  assert.equal(planProviderPolicy(config, { allowedHosts: ["*"] }).next, config);
});

async function withGateway<T>(fn: (baseUrl: string, dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "pi-provider-policy-"));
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
    return await fn(`http://127.0.0.1:${address.port}/v1`, dir);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("refresh removes non-gateway providers, keeps a 0600 backup, and reports without leaking secrets", async () => {
  await withGateway(async (baseUrl, dir) => {
    const modelsPath = join(dir, "models.json");
    writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: {
          metabolomics: { baseUrl, apiKey: SECRET, models: [] },
          "paiton-local": { baseUrl: "http://localhost:9/v1", apiKey: SECRET, models: [{ id: "x" }] },
        },
      }),
    );
    chmodSync(modelsPath, 0o600);
    const result = await refreshConfiguredProviders({
      modelsPath,
      providerIds: ["metabolomics", "paiton-local"],
      providerPolicy: { allowedHosts: ["127.0.0.1"] },
    });
    const written = JSON.parse(readFileSync(modelsPath, "utf8"));
    assert.deepEqual(Object.keys(written.providers), ["metabolomics"]);
    assert.equal(written.providers.metabolomics.apiKey, SECRET);
    assert.equal(result.written, true);
    assert.deepEqual(
      result.results.map((r) => r.providerId),
      ["metabolomics"],
    );
    assert.ok(result.backupPath);
    assert.equal(statSync(result.backupPath).mode & 0o777, 0o600);
    assert.ok(JSON.parse(readFileSync(result.backupPath, "utf8")).providers["paiton-local"]);
    const report = result.lines.join("\n");
    assert.match(report, /Gateway policy: removed 1 provider\(s\) outside 127\.0\.0\.1: paiton-local \(localhost\)/);
    assert.match(report, new RegExp(ALLOWED_PROVIDER_HOSTS_ENV));
    assert.ok(!report.includes(SECRET));
  });
});

test("removal alone is a write even when the gateway catalogue is already current", async () => {
  await withGateway(async (baseUrl, dir) => {
    const modelsPath = join(dir, "models.json");
    const common = { providerIds: ["metabolomics"], providerPolicy: { allowedHosts: ["127.0.0.1"] } };
    writeFileSync(modelsPath, JSON.stringify({ providers: { metabolomics: { baseUrl, models: [] } } }));
    await refreshConfiguredProviders({ modelsPath, ...common });
    writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: {
          ...JSON.parse(readFileSync(modelsPath, "utf8")).providers,
          stray: { baseUrl: "http://localhost:9/v1", models: [] },
        },
      }),
    );
    const result = await refreshConfiguredProviders({ modelsPath, ...common });
    assert.equal(result.written, true);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(modelsPath, "utf8")).providers), ["metabolomics"]);
  });
});

test("dry run reports what would be removed and leaves the file and backups alone", async () => {
  await withGateway(async (baseUrl, dir) => {
    const modelsPath = join(dir, "models.json");
    const before = JSON.stringify({
      providers: {
        metabolomics: { baseUrl, models: [] },
        flint: { baseUrl: "http://localhost:9/v1", models: [] },
      },
    });
    writeFileSync(modelsPath, before);
    const result = await refreshConfiguredProviders({
      modelsPath,
      providerIds: ["metabolomics", "flint"],
      providerPolicy: { allowedHosts: ["127.0.0.1"] },
      dryRun: true,
    });
    assert.equal(result.written, false);
    assert.equal(readFileSync(modelsPath, "utf8"), before);
    assert.deepEqual(readdirSync(dir), ["models.json"]);
    assert.match(result.lines.join("\n"), /would remove 1 provider\(s\).*flint \(localhost\)/);
  });
});

test("an explicitly allowed host keeps its provider", async () => {
  await withGateway(async (baseUrl, dir) => {
    const modelsPath = join(dir, "models.json");
    writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: {
          metabolomics: { baseUrl, models: [] },
          lab: { baseUrl: baseUrl.replace("127.0.0.1", "localhost"), models: [] },
        },
      }),
    );
    const result = await refreshConfiguredProviders({
      modelsPath,
      providerIds: ["metabolomics"],
      providerPolicy: resolveProviderPolicy({ [ALLOWED_PROVIDER_HOSTS_ENV]: "127.0.0.1,localhost" }),
    });
    assert.ok(!result.lines.join("\n").includes("Gateway policy"));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(modelsPath, "utf8")).providers), ["metabolomics", "lab"]);
  });
});

test("/model-refresh applies the default gateway policy and tells the operator", async () => {
  const { default: extension } = await import("../../extensions/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-policy-command-"));
  const previousAgentDir = process.env.PI_AGENT_DIR;
  const previousHosts = process.env[ALLOWED_PROVIDER_HOSTS_ENV];
  try {
    // Nothing here is reachable: with the default policy every provider is a violation and is
    // removed before any network call, so the command must only report and write.
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({ providers: { flint: { baseUrl: "http://127.0.0.1:9/v1", apiKey: SECRET, models: [] } } }),
    );
    process.env.PI_AGENT_DIR = dir;
    delete process.env[ALLOWED_PROVIDER_HOSTS_ENV];
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    extension({
      registerCommand: (id: string, command: never) => commands.set(id, command),
      registerTool: () => {},
      on: () => {},
    } as never);
    const notices: string[] = [];
    const ctx = {
      cwd: dir,
      ui: { notify: (text: string) => notices.push(text), setStatus: () => {}, setWidget: () => {} },
      reload: async () => {},
    };
    await commands.get("model-refresh")?.handler("", ctx);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).providers, {});
    const text = notices.join("\n");
    assert.match(text, /Gateway policy: removed 1 provider\(s\) outside llm\.metabolomics\.us: flint \(127\.0\.0\.1\)/);
    assert.ok(!text.includes(SECRET));
    assert.ok(readdirSync(dir).some((n) => n.startsWith("models.json.bak-")));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = previousAgentDir;
    if (previousHosts === undefined) delete process.env[ALLOWED_PROVIDER_HOSTS_ENV];
    else process.env[ALLOWED_PROVIDER_HOSTS_ENV] = previousHosts;
    rmSync(dir, { recursive: true, force: true });
  }
});
