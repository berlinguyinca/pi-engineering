import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveGatewayConfig } from "../../src/gateway/config.ts";
import { PiWorkerExecutor } from "../../src/workers/PiWorkerExecutor.ts";

let server: ReturnType<typeof createServer> | undefined;

async function probe(name: string, opts: { baseUrl?: string; api?: string; behave?: (req: any, res: any) => void; abortAfterMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dbg-agent-"));
  let baseUrl = opts.baseUrl;
  if (!baseUrl) {
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => (opts.behave ?? ((_r, r) => r.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "boom", code: "server_error" } }))))(req, res));
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  }
  writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { probe: { baseUrl, api: opts.api ?? "openai-completions", apiKey: "k", models: [{ id: "probe-model", contextWindow: 100_000, maxTokens: 4096 }] } } }));
  writeFileSync(join(dir, "note.txt"), "x\n");
  const executor = new PiWorkerExecutor({ agentDir: dir, aps: false, gatewayConfig: resolveGatewayConfig({ enabled: false }), transientSleep: async () => {}, transientRand: () => 0 });
  let captures = 0;
  (executor as any).workerErrorWriter = () => {
    captures++;
    return { record: async () => true };
  };
  const signal = opts.abortAfterMs ? AbortSignal.any([AbortSignal.timeout(opts.abortAfterMs)]) : undefined;
  let out: any;
  try {
    out = await executor.run({ role: "implementer", task: "t", tools: ["read"], cwd: dir, sessionId: "w-1", modelOverride: { provider: "probe", id: "probe-model" }, ...(signal ? { signal } : {}) });
  } catch (e) {
    out = { threw: String(e) };
  }
  await new Promise((r) => setTimeout(r, 150));
  console.log(`[${name}] captures=${captures} status=${out?.result?.status ?? out?.threw ?? "-"} error=${out?.error ?? out?.threw ?? "-"} summary=${String(out?.result?.summary ?? "").slice(0, 120)}`);
  server?.close();
  server = undefined;
}

test("debug: which failure shape reaches the E06 seam", async () => {
  await probe("http-500");
  await probe("socket-destroy", { behave: (_r, res) => res.socket?.destroy() });
  await probe("malformed-base-url", { baseUrl: "not://a valid url" });
  await probe("unknown-api-kind", { api: "no-such-api" });
  await probe("abort-mid-run", { abortAfterMs: 60 });
});
