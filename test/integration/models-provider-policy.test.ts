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
import { ALLOWED_PROVIDER_HOSTS_ENV, resolveProviderPolicy } from "../../src/models/providerPolicy.ts";
import { refreshConfiguredProviders } from "../../src/models/refresh.ts";

const SECRET = "sk-do-not-echo-me";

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
    assert.ok(result.lines.includes("Dry run — nothing written."));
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

test("a named provider is a targeted refresh and never removes other providers", async () => {
  const { default: extension } = await import("../../extensions/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-policy-targeted-"));
  const previousAgentDir = process.env.PI_AGENT_DIR;
  const previousHosts = process.env[ALLOWED_PROVIDER_HOSTS_ENV];
  try {
    const before = JSON.stringify({ providers: { flint: { baseUrl: "http://127.0.0.1:9/v1", models: [] } } });
    writeFileSync(join(dir, "models.json"), before);
    process.env.PI_AGENT_DIR = dir;
    delete process.env[ALLOWED_PROVIDER_HOSTS_ENV];
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    extension({
      registerCommand: (id: string, command: never) => commands.set(id, command),
      registerTool: () => {},
      on: () => {},
    } as never);
    const ctx = {
      cwd: dir,
      ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {} },
      reload: async () => {},
    };
    // Not a dry run: with the policy wrongly applied the non-gateway provider would be removed and written.
    await commands
      .get("model-refresh")
      ?.handler("flint --timeout 1", ctx)
      .catch(() => {});
    assert.equal(readFileSync(join(dir, "models.json"), "utf8"), before);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = previousAgentDir;
    if (previousHosts === undefined) delete process.env[ALLOWED_PROVIDER_HOSTS_ENV];
    else process.env[ALLOWED_PROVIDER_HOSTS_ENV] = previousHosts;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/model-sync never adds a provider the policy would remove again", async () => {
  const { default: extension } = await import("../../extensions/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-policy-sync-"));
  const previousAgentDir = process.env.PI_AGENT_DIR;
  const previousHosts = process.env[ALLOWED_PROVIDER_HOSTS_ENV];
  try {
    const modelsPath = join(dir, "models.json");
    writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: { gateway: { baseUrl: "https://llm.metabolomics.us/v1", apiKey: SECRET, models: [] } },
      }),
    );
    writeFileSync(
      join(dir, "canonical.json"),
      JSON.stringify({
        providers: {
          gateway: { baseUrl: "https://llm.metabolomics.us/v1" },
          rogue: { baseUrl: "http://localhost:8000/v1" },
        },
      }),
    );
    writeFileSync(join(dir, "model-sync.json"), JSON.stringify({ source: join(dir, "canonical.json") }));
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
      modelRegistry: { getProviderAuthStatus: () => ({ configured: true }) },
      ui: { notify: (text: string) => notices.push(text), setStatus: () => {}, setWidget: () => {} },
      reload: async () => {},
    };
    await commands.get("model-sync")?.handler("--check", ctx);
    const text = notices.join("\n");
    assert.match(text, /rogue: skipped — localhost is outside the gateway policy \(llm\.metabolomics\.us\)/);
    assert.match(text, /In sync\./);
    assert.ok(!/rogue: (updated|would update|needs-key)/.test(text));
    assert.ok(!text.includes(SECRET));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = previousAgentDir;
    if (previousHosts === undefined) delete process.env[ALLOWED_PROVIDER_HOSTS_ENV];
    else process.env[ALLOWED_PROVIDER_HOSTS_ENV] = previousHosts;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/model-refresh reports a policy removal even when the remaining allowed provider fails", async () => {
  const { default: extension } = await import("../../extensions/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-policy-failing-"));
  const previousAgentDir = process.env.PI_AGENT_DIR;
  const previousHosts = process.env[ALLOWED_PROVIDER_HOSTS_ENV];
  try {
    // "good" is allowed but unreachable (refresh fails); "bad" is outside the policy and is removed.
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          good: { baseUrl: "http://127.0.0.1:9/v1", models: [] },
          bad: { baseUrl: "http://localhost:9/v1", models: [] },
        },
      }),
    );
    process.env.PI_AGENT_DIR = dir;
    process.env[ALLOWED_PROVIDER_HOSTS_ENV] = "127.0.0.1";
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
    await commands.get("model-refresh")?.handler("--timeout 1", ctx);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).providers), ["good"]);
    const text = notices.join("\n");
    assert.match(text, /Removed providers: bad\./);
    assert.match(text, /choose a gateway model with \/model/);
    assert.ok(readdirSync(dir).some((n) => n.startsWith("models.json.bak-")));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = previousAgentDir;
    if (previousHosts === undefined) delete process.env[ALLOWED_PROVIDER_HOSTS_ENV];
    else process.env[ALLOWED_PROVIDER_HOSTS_ENV] = previousHosts;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/model-refresh --dry-run still reports a would-remove policy line when the allowed provider fails", async () => {
  const { default: extension } = await import("../../extensions/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-policy-dry-failing-"));
  const previousAgentDir = process.env.PI_AGENT_DIR;
  const previousHosts = process.env[ALLOWED_PROVIDER_HOSTS_ENV];
  try {
    const before = JSON.stringify({
      providers: {
        good: { baseUrl: "http://127.0.0.1:9/v1", models: [] },
        bad: { baseUrl: "http://localhost:9/v1", models: [] },
      },
    });
    writeFileSync(join(dir, "models.json"), before);
    process.env.PI_AGENT_DIR = dir;
    process.env[ALLOWED_PROVIDER_HOSTS_ENV] = "127.0.0.1";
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
    await commands.get("model-refresh")?.handler("--dry-run --timeout 1", ctx);
    assert.equal(readFileSync(join(dir, "models.json"), "utf8"), before);
    assert.match(notices.join("\n"), /bad \(localhost\)/);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = previousAgentDir;
    if (previousHosts === undefined) delete process.env[ALLOWED_PROVIDER_HOSTS_ENV];
    else process.env[ALLOWED_PROVIDER_HOSTS_ENV] = previousHosts;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the startup drift check screens the canonical set with the gateway policy", async () => {
  const { default: extension } = await import("../../extensions/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-policy-startup-"));
  const previousAgentDir = process.env.PI_AGENT_DIR;
  const previousHosts = process.env[ALLOWED_PROVIDER_HOSTS_ENV];
  try {
    process.env.PI_AGENT_DIR = dir;
    delete process.env[ALLOWED_PROVIDER_HOSTS_ENV];
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({
        providers: { gateway: { baseUrl: "https://llm.metabolomics.us/v1", apiKey: SECRET, models: [] } },
      }),
    );
    writeFileSync(
      join(dir, "model-sync.json"),
      JSON.stringify({ source: join(dir, "canonical.json"), checkOnStart: true }),
    );
    const handlers: Array<(event: unknown, ctx: unknown) => void> = [];
    extension({
      registerCommand: () => {},
      registerTool: () => {},
      on: (name: string, handler: (event: unknown, ctx: unknown) => void) => {
        if (name === "session_start") handlers.push(handler);
      },
    } as never);
    assert.ok(handlers.length > 0, "the extension must watch session_start");
    const startSession = async (): Promise<string[]> => {
      const notices: string[] = [];
      for (const handler of handlers) {
        handler(
          {},
          {
            hasUI: true,
            modelRegistry: { getProviderAuthStatus: () => ({ configured: true }) },
            ui: new Proxy({ notify: (text: string) => notices.push(text) } as Record<string, unknown>, {
              get: (target, key) => target[key as string] ?? (() => {}),
            }),
          },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      return notices;
    };

    // The only drift is a provider the policy refuses: nothing to tell the operator.
    writeFileSync(
      join(dir, "canonical.json"),
      JSON.stringify({
        providers: {
          gateway: { baseUrl: "https://llm.metabolomics.us/v1" },
          rogue: { baseUrl: "http://localhost:8000/v1" },
        },
      }),
    );
    assert.deepEqual(await startSession(), []);

    // Control: drift on an allowed provider is still reported.
    writeFileSync(
      join(dir, "canonical.json"),
      JSON.stringify({
        providers: {
          gateway: { baseUrl: "https://llm.metabolomics.us/v1" },
          second: { baseUrl: "https://llm.metabolomics.us/v2" },
        },
      }),
    );
    const notices = await startSession();
    assert.equal(notices.length, 1);
    assert.match(notices[0] ?? "", /Providers differ from the canonical set/);
    assert.ok(!(notices[0] ?? "").includes("rogue"));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = previousAgentDir;
    if (previousHosts === undefined) delete process.env[ALLOWED_PROVIDER_HOSTS_ENV];
    else process.env[ALLOWED_PROVIDER_HOSTS_ENV] = previousHosts;
    rmSync(dir, { recursive: true, force: true });
  }
});
