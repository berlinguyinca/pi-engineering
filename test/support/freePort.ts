import { createServer } from "node:net";

/**
 * A TCP port that is free on 127.0.0.1 right now, chosen by the kernel. Tests that must hand a port to a child
 * process use this instead of `base + Math.random()`: concurrent CI shards and pipelines share one host's network
 * namespace, and a small random range collides there. (The port is released before it is returned, so a race is
 * still possible in principle, but it needs another process to grab exactly this ephemeral port in the gap.)
 */
export async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("could not read the ephemeral port"))));
    });
  });
}
