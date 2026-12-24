/**
 * The verify_* tools against real dependencies: HTTP servers, headless Chromium, `sh` and `grep`.
 * Only `gh` is a script, which answers what the real one answers in each situation.
 */
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { formatStubReport, scanStubs } from "../../src/delivery/stubScan.ts";
import { type VerifyDetails, buildVerifyTools } from "../../src/delivery/tools.ts";
import { formatCiReport, verifyCi } from "../../src/delivery/verifyCi.ts";
import { verifyDeploy } from "../../src/delivery/verifyDeploy.ts";
import { formatWebReport, verifyWeb } from "../../src/delivery/verifyWeb.ts";

const servers: Server[] = [];
let work = "";
let broken = "";
let reference = "";
/** Accepts requests and never answers. */
let silent = "";

type Page = { type?: string; body: string; headers?: Record<string, string> };
async function serve(pages: Record<string, Page> | undefined): Promise<string> {
  const server = createServer((req, res) => {
    if (!pages) return;
    const page = pages[req.url ?? "/"];
    res.writeHead(page ? 200 : 404, { "content-type": page?.type ?? "text/html", ...page?.headers });
    res.end(page?.body ?? "not found");
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const text = (words: string) => `<p>${`${words} `.repeat(4)}</p>`;

async function files(name: string, contents: Record<string, string>): Promise<string> {
  const root = join(work, name);
  for (const [file, content] of Object.entries(contents)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), content);
  }
  return root;
}

before(async () => {
  work = await mkdtemp(join(tmpdir(), "pe-verify-"));
  // Nav links to a page that 404s, and a script error.
  broken = await serve({
    "/": {
      body: `<a href="/compare">Compare</a> <a href="/docs">Docs</a>${text("Denoise your spectra here.")}<script>undefinedFunction()</script>`,
    },
    "/docs": { body: text("API documentation for the service.") },
    "/healthz": { type: "application/json", body: '{"status":"ok","version":"1.3.1-stub"}' },
  });
  reference = await serve({
    "/app/": {
      body: `<a href="/app/compare">Compare</a> <a href="/app/data.csv">Data</a>${text("Reference denoiser home page.")}`,
    },
    "/app/compare": { body: text("Side by side comparison of engines.") },
    "/app/data.csv": {
      type: "application/octet-stream",
      body: "a,b",
      headers: { "content-disposition": "attachment" },
    },
  });
  silent = await serve(undefined);
});
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  await rm(work, { recursive: true, force: true });
});

test("verify_web finds the 404, the script error and what the reference has, and saves screenshots", async () => {
  const outDir = join(work, "web");
  const r = await verifyWeb({ url: `${broken}/`, reference: `${reference}/app/`, routes: ["/batch"], outDir });
  assert.equal(r.ok, false);
  const defects = r.defects.join("\n");
  assert.match(defects, /\/compare: status 404/);
  assert.match(defects, /\/batch: status 404/);
  assert.match(defects, /console error/);
  assert.match(defects, /route \/compare works on the reference but not here/);
  const desktop = r.pages[0]?.shots.desktop ?? "";
  assert.ok((await stat(desktop)).size > 1000);
  assert.ok(formatWebReport(r).includes(desktop), "the exact screenshot path is listed");
  assert.equal(JSON.parse(await readFile(join(outDir, "report.json"), "utf8")).defects.length, r.defects.length);
});

test("verify_web passes a healthy site under a path, does not call a download broken, and opens every named route", async () => {
  const site = { url: `${reference}/app/`, outDir: join(work, "web-ok") };
  const all = await verifyWeb(site);
  assert.equal(all.ok, true, all.defects.join("; "));
  assert.equal(all.pages.length, 3);
  // The page limit is for what the crawl finds, never for what the request named.
  const limited = await verifyWeb({ ...site, routes: ["/compare", "/missing"], maxPages: 1 });
  assert.match(limited.defects.join("\n"), /\/app\/missing: status 404/);
});

test("verify_web says when linked pages were left out", async () => {
  const r = await verifyWeb({ url: `${reference}/app/`, maxPages: 1, outDir: join(work, "web-1") });
  assert.equal(r.unvisited, 2);
  assert.match(formatWebReport(r), /2 more linked page\(s\) not opened/);
});

test("cancelling stops every tool at once, and what did not finish is not a pass", async () => {
  const pending = await fakeGh("cancel", `echo '[{"name":"ci","state":"PENDING","bucket":"pending"}]'`);
  const started = Date.now();
  const signal = AbortSignal.timeout(1500);
  const [web, deploy, ci] = await Promise.all([
    verifyWeb({ url: silent, outDir: join(work, "web-cancel"), signal }),
    verifyDeploy({ url: silent, internal: true, signal }),
    verifyCi({ cwd: work, gh: pending, signal }),
  ]);
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
  assert.equal(web.ok, false);
  assert.match(web.error ?? "", /stopped/);
  assert.equal(deploy.ok, false);
  assert.equal(ci.status, "unknown");
  const scan = await scanStubs({ path: work, signal: AbortSignal.abort() });
  assert.equal(scan.ok, false);
  assert.match(scan.error ?? "", /stopped/);
});

test("verify_deploy fails a plain-http service that calls itself a stub and lacks a route and the commit", async () => {
  const r = await verifyDeploy({ url: broken, routes: ["/compare"], expectCommit: "abcdef1234" });
  const ok = Object.fromEntries(r.checks.map((c) => [c.name, c.ok]));
  assert.equal(r.ok, false);
  assert.deepEqual(ok, {
    dns: true,
    tls: false,
    "GET /healthz": true,
    "GET /": true,
    "GET /compare": false,
    "no-stub": false,
    commit: false,
  });
  assert.equal((await verifyDeploy({ url: "not a url" })).checks[0]?.name, "url");
});

test("verify_deploy passes an internal service that reports the commit", async () => {
  const url = await serve({ "/": { body: "home" }, "/healthz": { body: '{"commit":"abcdef1234567"}' } });
  const r = await verifyDeploy({ url, internal: true, expectCommit: "abcdef1234" });
  assert.equal(r.ok, true, JSON.stringify(r.checks));
});

test("verify_stubs reports self-described stand-ins, and leaves out tests, test doubles and marked files", async () => {
  const root = await files("tests/repo", {
    "pkg/denoise.py": '"""Stub denoise module for Python 3.9"""\ndef denoise(mz):\n    return mz\n',
    "pkg/engine.py":
      "from unittest import mock\n\ndummy = 1  # module\n# remove the stub implementation; use the real one\n",
    "pkg/scanner.ts": "// pi-delivery: allow-stub-text\n\n// finds a stub module\n",
    "tests/test_x.py": '"""Stub module for this test only"""\n',
    "mocks/server.ts": "// mock service for tests\n",
    "node_modules/x/index.js": "// mock implementation\n",
  });
  const r = await scanStubs({ path: root });
  assert.deepEqual(
    r.hits.map((h) => `${h.file}:${h.line}`),
    ["pkg/denoise.py:1"],
    "a scanned directory that itself lies under tests/ is still scanned",
  );
  assert.match(formatStubReport(r), /pkg\/denoise\.py:1/);
  await rm(join(root, "pkg/denoise.py"));
  assert.equal((await scanStubs({ path: root })).ok, true);
});

test("verify_stubs never reports a clean scan of something it could not read, and refuses option-like hosts", async () => {
  const missing = await scanStubs({ path: join(work, "no-such-dir") });
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /no-such-dir/);
  for (const host of ["-oProxyCommand=touch /x", "-v", ""])
    assert.match((await scanStubs({ path: "/opt", host })).error ?? "", /invalid host/, host);
});

test("this repository's own source, which talks about stubs a lot, scans clean", async () => {
  const r = await scanStubs({ path: join(import.meta.dirname, "../../src") });
  assert.equal(r.ok, true, formatStubReport(r));
});

/** A `gh` that runs `script`; it counts its calls in `<name>.calls`. */
async function fakeGh(name: string, script: string): Promise<string> {
  const path = join(work, `gh-${name}`);
  await writeFile(path, `#!/bin/sh\necho x >> '${join(work, `${name}.calls`)}'\n${script}\n`);
  await chmod(path, 0o755);
  return path;
}
const calls = async (name: string) => (await readFile(join(work, `${name}.calls`), "utf8")).trim().split("\n").length;
const none = "echo \"no checks reported on the 'x' branch\" >&2; exit 1";

test("verify_ci waits for pending checks, then reports the outcome", async () => {
  const gh = await fakeGh(
    "waits",
    `n=$(wc -l < '${join(work, "waits.calls")}')
[ "$n" -ge 3 ] && b=pass || b=pending
echo "[{\\"name\\":\\"ci\\",\\"state\\":\\"X\\",\\"bucket\\":\\"$b\\"},{\\"name\\":\\"docs\\",\\"state\\":\\"SKIPPED\\",\\"bucket\\":\\"skipping\\"}]"; exit 8`,
  );
  assert.equal((await verifyCi({ cwd: work, gh, pollMs: 10 })).status, "pass");
  assert.equal(await calls("waits"), 3);
  const failed = await fakeGh(
    "fails",
    `echo '[{"name":"ci","state":"FAILURE","bucket":"fail","link":"https://ci/1"}]'`,
  );
  const r = await verifyCi({ cwd: work, gh: failed, pollMs: 10 });
  assert.equal(r.status, "fail");
  assert.match(formatCiReport(r), /fail\s+ci {2}https:\/\/ci\/1/);
});

test("verify_ci: no pull request or no CI is not applicable; just after a push it waits for checks to register", async () => {
  const noPr = await fakeGh("nopr", 'echo "no pull requests found for branch \\"x\\"" >&2; exit 1');
  assert.equal((await verifyCi({ cwd: work, gh: noPr })).status, "not_applicable");
  const noCi = await fakeGh("noci", none);
  assert.equal((await verifyCi({ cwd: work, gh: noCi, pollMs: 10, graceMs: 50 })).status, "not_applicable");
  assert.ok((await calls("noci")) > 1);
  const late = await fakeGh(
    "late",
    `[ "$(wc -l < '${join(work, "late.calls")}')" -ge 3 ] || { ${none}; }
echo '[{"name":"ci","state":"SUCCESS","bucket":"pass"}]'`,
  );
  assert.equal((await verifyCi({ cwd: work, gh: late, pollMs: 10 })).status, "pass");
});

test("verify_ci: a timeout or an error is unknown, a network error is retried, and an option is not a PR", async () => {
  const pending = await fakeGh("pending", `echo '[{"name":"ci","state":"PENDING","bucket":"pending"}]'`);
  const timedOut = await verifyCi({ cwd: work, gh: pending, pollMs: 10, timeoutMs: 50 });
  assert.equal(timedOut.status, "unknown");
  assert.match(formatCiReport(timedOut), /UNKNOWN.*still pending/);
  assert.equal((await verifyCi({ cwd: work, gh: join(work, "no-gh") })).status, "unknown");
  const network = await fakeGh("network", 'echo "error connecting to api.github.com" >&2; exit 1');
  assert.equal((await verifyCi({ cwd: work, gh: network, pollMs: 10, timeoutMs: 100 })).status, "unknown");
  assert.ok((await calls("network")) > 1);
  for (const pr of ["-Rother/repo", "--web", "1; rm -rf x"])
    assert.match((await verifyCi({ cwd: work, gh: pending, pr })).reason ?? "", /invalid pr/, pr);
});

test("the tools hand their verdict to hooks as details and resolve paths against the session's directory", async () => {
  await files("session/app", { "core.py": "# mock response for now\n" });
  const tools = buildVerifyTools(join(work, "out"));
  const run = async (name: string, params: object) => {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, name);
    const ctx = { cwd: join(work, "session") };
    return (await tool.execute("1", params as never, undefined, undefined, ctx as never)).details as VerifyDetails;
  };
  assert.deepEqual(await run("verify_stubs", { path: "app" }), {
    check: "stubs",
    status: "fail",
    target: join(work, "session/app"),
  });
  assert.equal((await run("verify_stubs", { path: "nowhere" })).status, "unknown");
  const web = await run("verify_web", { url: `${reference}/app/` });
  assert.equal(web.status, "pass");
  assert.deepEqual(web.routes, ["/", "/compare"]);
});
