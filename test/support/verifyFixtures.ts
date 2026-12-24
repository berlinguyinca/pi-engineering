/** Fixtures of the verify_* tool tests: throwaway HTTP servers, files and a scripted `gh`. */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";

/** One temporary directory and its servers, removed after the test file. */
export const work = await mkdtemp(join(tmpdir(), "pe-verify-"));
const servers: Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  await rm(work, { recursive: true, force: true });
});

type Page = { type?: string; body?: string; headers?: Record<string, string>; status?: number; hang?: boolean };
/** Serves `pages`; without any it accepts requests and never answers. */
export async function serve(pages: Record<string, Page> | undefined): Promise<string> {
  const server = createServer((req, res) => {
    if (!pages) return;
    const page = pages[req.url ?? "/"];
    if (page?.hang) return;
    res.writeHead(page ? (page.status ?? 200) : 404, { "content-type": page?.type ?? "text/html", ...page?.headers });
    res.end(page?.body ?? "not found");
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
export const text = (words: string) => `<p>${`${words} `.repeat(4)}</p>`;

export async function files(name: string, contents: Record<string, string>): Promise<string> {
  const root = join(work, name);
  for (const [file, content] of Object.entries(contents)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), content);
  }
  return root;
}

/** A site whose navigation links to a page that 404s, with a script error, that calls itself a stub. */
export const brokenSite = () =>
  serve({
    "/": {
      body: `<a href="/compare">Compare</a> <a href="/docs">Docs</a>${text("Denoise your spectra here.")}<script>undefinedFunction()</script>`,
    },
    "/docs": { body: text("API documentation for the service.") },
    "/healthz": { type: "application/json", body: '{"status":"ok","version":"1.3.1-stub"}' },
  });

/** A `gh` that runs `script`; it counts its calls in `<name>.calls`. */
export async function fakeGh(name: string, script: string): Promise<string> {
  const path = join(work, `gh-${name}`);
  await writeFile(path, `#!/bin/sh\necho x >> '${join(work, `${name}.calls`)}'\n${script}\n`);
  await chmod(path, 0o755);
  return path;
}
export const calls = async (name: string) =>
  (await readFile(join(work, `${name}.calls`), "utf8")).trim().split("\n").length;
