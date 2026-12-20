import { copyFileSync, cpSync, mkdirSync } from "node:fs";
// Loaded only inside the isolated Pi process. The broker independently validates every request.
import { request } from "node:http";
import { Readable } from "node:stream";
const endpoint = "https://llm.metabolomics.us/v1/chat/completions";
if (process.env.PI_CODING_AGENT_DIR === "/tmp/home/.pi/agent" && process.env.PI_WORKER_BRIDGE === "1") {
  mkdirSync("/tmp/home/.pi/agent", { recursive: true });
  if (process.argv[1]?.endsWith("/cli.js")) cpSync("/opt/input", "/work", { recursive: true });
  copyFileSync("/opt/config/models.json", "/tmp/home/.pi/agent/models.json");
}
export default function installGateway() {
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.url !== endpoint || req.method !== "POST") throw Error("Only the Pi gateway is available");
    const body = Buffer.from(await req.arrayBuffer());
    return new Promise<Response>((accept, reject) => {
      const out = request(
        { socketPath: "/opt/config/gateway.sock", path: "/v1/chat/completions", method: "POST", signal: req.signal },
        (res) => {
          accept(
            new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
              status: res.statusCode,
              headers: { "content-type": res.headers["content-type"] ?? "text/event-stream" },
            }),
          );
        },
      );
      out.on("error", reject);
      out.end(body);
    });
  };
}
