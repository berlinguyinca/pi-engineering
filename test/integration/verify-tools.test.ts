/** verify_web, and cancelling every verify tool, against loopback servers and headless Chromium. */
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { before, test } from "node:test";
import { scanStubs } from "../../src/delivery/stubScan.ts";
import { type VerifyDetails, buildVerifyTools } from "../../src/delivery/tools.ts";
import { verifyCi } from "../../src/delivery/verifyCi.ts";
import { verifyDeploy } from "../../src/delivery/verifyDeploy.ts";
import { formatWebReport, verifyWeb } from "../../src/delivery/verifyWeb.ts";
import { brokenSite, fakeGh, serve, text, work } from "../support/verifyFixtures.ts";

let broken = "";
let reference = "";
let silent = "";
before(async () => {
  broken = await brokenSite();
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

test("verify_web follows a redirect within the site, and says when an address leads elsewhere", async () => {
  const to = (location: string) => ({ body: "", status: 302, headers: { location } });
  const home = { body: `<a href="/broken">Broken</a>${text("The real home page of the service.")}` };
  const target = (await serve({ "/": home })).replace("127.0.0.1", "localhost");
  const url = await serve({ "/": to(`${target}/`) });
  const moved = await verifyWeb({ url, outDir: join(work, "web-moved") });
  assert.match(moved.defects.join("\n"), /localhost:\d+\/broken: status 404/);

  const own = await serve({ "/": { body: text("The home page of the service.") }, "/compare": to("/"), "/x": to("/") });
  const back = await verifyWeb({ url: `${own}/`, routes: ["/compare"], outDir: join(work, "web-back") });
  assert.match(back.defects.join("\n"), /\/compare: leads back to the start page/);

  const file = await verifyWeb({ url: `${reference}/app/data.csv`, outDir: join(work, "web-file") });
  assert.equal(file.ok, false, "a download is not a website");
});

test("verify_web gives each page its own screenshot, and a time limit keeps what was checked", async () => {
  const links = '<a href="/a/b">1</a> <a href="/a_b">2</a>';
  const pages = { "/": { body: links + text("The home page.") }, "/a/b": { body: text("The first page.") } };
  const url = await serve({ ...pages, "/a_b": { body: text("The second page.") } });
  const r = await verifyWeb({ url: `${url}/`, outDir: join(work, "web-shots") });
  assert.equal(new Set(r.pages.map((p) => p.shots.desktop)).size, 3);

  const slow = await serve({
    "/": { body: `<a href="${"/slow"}">s</a>${text("The home page.")}` },
    "/slow": { hang: true },
  });
  const cut = await verifyWeb({ url: `${slow}/`, outDir: join(work, "web-cut"), totalMs: 6_000 });
  assert.equal(cut.ok, false);
  assert.equal(cut.pages[0]?.status, 200);
  assert.match(cut.error ?? "", /time limit/);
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

test("the verify_web tool hands its verdict and the opened routes to hooks", async () => {
  const tool = buildVerifyTools(join(work, "out")).find((t) => t.name === "verify_web");
  const url = `${reference}/app/`;
  const result = await tool?.execute("1", { url } as never, undefined, undefined, { cwd: work } as never);
  const details = result?.details as VerifyDetails;
  assert.equal(details.status, "pass");
  assert.deepEqual(details.routes, ["/", "/compare"]);
});
