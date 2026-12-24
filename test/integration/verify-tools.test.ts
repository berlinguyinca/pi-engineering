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
