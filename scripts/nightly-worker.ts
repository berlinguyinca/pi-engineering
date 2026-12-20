import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { allowedRequest, completionTracker, sandboxArgs } from "../src/workers/headlessSandbox.ts";

const endpoint = "https://llm.metabolomics.us/v1";
const [expected, prompt, ...files] = process.argv.slice(2);
if (!expected || !prompt || prompt.startsWith("-"))
  throw Error("Usage: node scripts/nightly-worker.ts 'expected last line' 'task' [public-input ...]");
function credential(): string {
  try {
    const provider = JSON.parse(readFileSync(join(homedir(), ".pi/agent/models.json"), "utf8")).providers.metabolomics;
    if (
      provider.baseUrl === endpoint &&
      typeof provider.apiKey === "string" &&
      provider.apiKey &&
      !provider.apiKey.startsWith("!")
    )
      return provider.apiKey;
  } catch {}
  throw Error("A configured Pi gateway is required");
}
const key = credential();
const model = "qwen4";
const stop = new AbortController();
const cancel = () => stop.abort();
process.on("SIGTERM", cancel);
process.on("SIGINT", cancel);
const work = mkdtempSync(join(realpathSync(tmpdir()), "pi-proposal-"));
try {
  let bytes = 0;
  for (const file of files) {
    const input = resolve(file);
    const rel = relative(process.cwd(), input);
    const stat = lstatSync(input);
    bytes += stat.size;
    if (
      rel.startsWith("..") ||
      rel.split("/").some((x) => x.startsWith(".")) ||
      realpathSync(input) !== input ||
      !stat.isFile() ||
      bytes > 16 * 1024 * 1024
    )
      throw Error("Supply regular, non-hidden project files only");
    const dest = join(work, rel);
    mkdirSync(resolve(dest, ".."), { recursive: true });
    copyFileSync(input, dest);
  }
} catch {
  rmSync(work, { recursive: true, force: true });
  throw Error("Invalid or unreadable input");
}
const bridge = mkdtempSync(join(tmpdir(), "pi-gateway-"));
let remaining = 24;
let busy = false;
let completedResponse = false;

const broker = createServer(async (req, res) => {
  if (busy) {
    res.writeHead(429).end();
    return;
  }
  busy = true;
  res.once("close", () => {
    busy = false;
  });
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  try {
    if (req.url !== "/v1/chat/completions" || req.method !== "POST" || --remaining < 0) throw Error();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) throw Error();
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body?.model !== model || !Array.isArray(body.messages)) throw Error();
    const result = await fetch(`${endpoint}/chat/completions`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([abort.signal, stop.signal, AbortSignal.timeout(120000)]),
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(allowedRequest(body, model)),
    });
    if (!result.ok || !result.body) {
      res.writeHead(502).end("Gateway declined request");
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const stream = Readable.fromWeb(result.body);
    const tracker = completionTracker();
    stream.on("data", (chunk: Buffer) => {
      if (tracker(chunk.toString("utf8"))) completedResponse = true;
    });
    stream.on("error", () => res.destroy()).pipe(res);
  } catch {
    res.writeHead(403).end("Worker request denied");
  }
});
try {
  writeFileSync(
    join(bridge, "models.json"),
    JSON.stringify({
      providers: {
        metabolomics: {
          api: "openai-completions",
          baseUrl: endpoint,
          apiKey: "isolated",
          models: [{ id: model, name: model, contextWindow: 32000, maxTokens: 4096 }],
        },
      },
    }),
  );
  broker.listen(join(bridge, "gateway.sock"));
  await once(broker, "listening");
  const command = [
    "/usr/bin/node",
    "--import",
    "/opt/sandboxFetch.ts",
    "/opt/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    "-p",
    "--extension",
    "/opt/sandboxFetch.ts",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--provider",
    "metabolomics",
    "--model",
    model,
    prompt,
  ];
  const child = spawn(
    "/usr/bin/systemd-run",
    [
      "--user",
      "--scope",
      "--quiet",
      "-p",
      "MemoryMax=1G",
      "-p",
      "TasksMax=64",
      "-p",
      "CPUQuota=200%",
      "-p",
      "RuntimeMaxSec=900",
      "/usr/bin/bwrap",
      ...sandboxArgs(work, command, bridge),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const terminate = () => child.kill("SIGKILL");
  if (stop.signal.aborted) terminate();
  else stop.signal.addEventListener("abort", terminate, { once: true });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (s: string) => {
    output = (output + s).slice(-65536);
  });
  child.stderr.setEncoding("utf8").on("data", (s: string) => {
    errors = (errors + s).slice(-4096);
  });
  const [status] = await once(child, "close");
  stop.signal.removeEventListener("abort", terminate);
  const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : ""));
  if (status !== 0 || output.trimEnd().split("\n").at(-1) !== expected || !completedResponse) {
    console.error(clean(errors), "Worker failed or output did not match", {
      status,
      completedResponse,
      chars: output.length,
      markerPresent: output.includes(expected),
    });
    process.exitCode = 1;
  } else console.log(clean(output));
} finally {
  process.off("SIGTERM", cancel);
  process.off("SIGINT", cancel);
  stop.abort();
  rmSync(work, { recursive: true, force: true });
  broker.close();
  broker.closeAllConnections();
  rmSync(bridge, { recursive: true, force: true });
}
