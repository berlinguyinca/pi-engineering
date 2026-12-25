/**
 * verify_web: look at a website the way a user does, and fail loudly when it is broken.
 *
 * Crawls same-origin pages reachable from `url` plus every `routes` entry (pages the
 * spec requires even when no link points at them: deleting a broken nav link does
 * not fix the page), records status, console errors, failed sub-requests and visible
 * text, and saves desktop + phone screenshots. With `reference` it crawls that site
 * too and reports routes the reference has and this site lacks, so the agent can
 * compare screenshots pairwise.
 *
 * A missing browser is a FAILED check with install instructions, never a pass.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, BrowserContext } from "playwright";
import { launchChromium } from "../cav/browser.ts";
import { stopReason } from "./stubScan.ts";

export interface WebPage {
  url: string;
  status: number | string;
  consoleErrors: string[];
  failedRequests: string[];
  title: string;
  textChars: number;
  shots: { desktop?: string; phone?: string };
  /** The address answered, but not with the page that was asked for. */
  problem?: string;
}

export interface WebReport {
  ok: boolean;
  url: string;
  pages: WebPage[];
  defects: string[];
  reference?: { url: string; pages: WebPage[]; missingRoutes: string[] };
  /** Pages that were linked but not opened because of the page limit. */
  unvisited: number;
  outDir: string;
  error?: string;
}

export interface VerifyWebOptions {
  url: string;
  routes?: string[];
  reference?: string;
  maxPages?: number;
  outDir: string;
  /** Per page load. */
  timeoutMs?: number;
  /** For the whole run (default 10 minutes); what was checked until then is reported as a failed check. */
  totalMs?: number;
  signal?: AbortSignal;
}

const VIEWPORTS = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const;

function slug(u: string): string {
  const p = new URL(u);
  return `${(p.pathname.replace(/^\/+|\/+$/g, "") || "index") + (p.search ? `_${p.search.slice(1)}` : "")}`
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .slice(0, 80);
}

/** `route` under the start URL's path: ("http://h/app/", "/about") -> "http://h/app/about". */
export function routeUrl(start: string, route: string): string {
  const u = new URL(start);
  const base = u.pathname.endsWith("/") ? u.toString() : `${u.origin}${u.pathname}/`;
  return new URL(route.replace(/^\//, ""), base).toString();
}

/** A crawled URL as a route relative to the start URL ("http://h/app/about" -> "/about"). */
export function routeOf(start: string, url: string): string {
  const basePath = new URL(start).pathname.replace(/\/$/, "");
  let p = new URL(url).pathname;
  if (basePath && p.startsWith(`${basePath}/`)) p = p.slice(basePath.length);
  else if (basePath && p === basePath) p = "/";
  return p.replace(/\/$/, "") || "/";
}

/** http and https, with and without "www.", and the names of this machine are one site. */
function site(url: string): string {
  const host = new URL(url).hostname.replace(/^www\./, "");
  return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(host) ? "localhost" : host;
}

async function crawl(
  browser: Browser,
  start: string,
  routes: string[],
  outDir: string,
  maxPages: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ pages: WebPage[]; unvisited: number }> {
  await mkdir(outDir, { recursive: true });
  const origins = new Set([new URL(start).origin]);
  // Routes resolve under the start URL, so a site mounted at /app/ is checked at /app/about.
  const named = routes.map((r) => routeUrl(start, r));
  const queue = [start, ...named];
  /** Where the start URL ends up. */
  let landing = start;
  const seen = new Set<string>();
  // Named routes are always opened; the limit is for what the crawl finds.
  const limit = maxPages + routes.length;
  const pages: WebPage[] = [];
  while (queue.length > 0 && seen.size < limit && !signal.aborted) {
    const url = (queue.shift() as string).split("#")[0] ?? "";
    if (seen.has(url)) continue;
    seen.add(url);
    const page: WebPage = {
      url,
      status: "not loaded",
      consoleErrors: [],
      failedRequests: [],
      title: "",
      textChars: 0,
      shots: {},
    };
    for (const [name, viewport] of Object.entries(VIEWPORTS) as Array<
      [keyof typeof VIEWPORTS, { width: number; height: number }]
    >) {
      let ctx: BrowserContext | undefined;
      try {
        ctx = await browser.newContext({ viewport });
        const pg = await ctx.newPage();
        if (name === "desktop") {
          pg.on("console", (m) => {
            if (m.type() === "error") page.consoleErrors.push(m.text().slice(0, 300));
          });
          pg.on("pageerror", (e) => page.consoleErrors.push(`pageerror: ${String(e).slice(0, 300)}`));
          pg.on("response", (r) => {
            if (r.status() >= 400) page.failedRequests.push(`${r.status()} ${r.url()}`);
          });
          pg.on("requestfailed", (r) => page.failedRequests.push(`FAILED ${r.url()}`));
        }
        // "load", then a short best-effort idle: SSE/websocket/polling apps never reach networkidle.
        const resp = await pg.goto(url, { waitUntil: "load", timeout: timeoutMs });
        await pg.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
        if (name === "desktop") {
          page.status = resp?.status() ?? "no response";
          page.title = await pg.title();
          page.textChars = (await pg.innerText("body").catch(() => "")).trim().length;
          const end = pg.url().split("#")[0] ?? "";
          if (url === start) {
            landing = end;
            if (site(end) === site(start)) origins.add(new URL(end).origin);
            else page.problem = `leads to another site, ${new URL(end).origin}`;
          } else if (named.includes(url) && end !== url && end === landing)
            page.problem = "leads back to the start page";
          const links = await pg.$$eval("a[href]", (els) => els.map((e) => (e as unknown as { href: string }).href));
          for (const l of links) {
            try {
              const u = new URL(l);
              if (origins.has(u.origin) && (u.protocol === "http:" || u.protocol === "https:"))
                queue.push(u.toString());
            } catch {
              // not a URL
            }
          }
        }
        const shot = join(outDir, `${String(pages.length + 1).padStart(2, "0")}-${slug(url)}.${name}.png`);
        await pg.screenshot({ path: shot, fullPage: true });
        page.shots[name] = shot;
      } catch (e) {
        // A linked file is not a page to look at.
        if (String(e).includes("Download is starting"))
          page.status = url === start ? "a download, not a page" : "download";
        else if (name === "desktop")
          page.status = `ERROR ${e instanceof Error ? (e.message.split("\n")[0] ?? "").slice(0, 200) : String(e)}`;
      } finally {
        await ctx?.close().catch(() => undefined);
      }
    }
    if (signal.aborted) break; // this page was cut off; what was checked before it is reported
    page.failedRequests = [...new Set(page.failedRequests)];
    pages.push(page);
  }
  const unvisited = new Set(queue.map((u) => u.split("#")[0] ?? "").filter((u) => !seen.has(u))).size;
  return { pages, unvisited };
}

export function webDefects(pages: WebPage[]): string[] {
  const out: string[] = [];
  for (const p of pages) {
    if (p.status === "download") continue;
    const ok = typeof p.status === "number" && p.status >= 200 && p.status < 300;
    if (!ok) out.push(`${p.url}: status ${p.status}`);
    if (p.problem) out.push(`${p.url}: ${p.problem}`);
    if (p.consoleErrors.length > 0)
      out.push(`${p.url}: ${p.consoleErrors.length} console error(s), first: ${p.consoleErrors[0]}`);
    const failed = p.failedRequests.filter((r) => !r.endsWith(` ${p.url}`));
    if (failed.length > 0) out.push(`${p.url}: failed requests: ${failed.slice(0, 3).join(", ")}`);
    if (ok && p.textChars < 40) out.push(`${p.url}: page is near-empty (${p.textChars} chars of text)`);
  }
  return out;
}

export async function verifyWeb(opts: VerifyWebOptions): Promise<WebReport> {
  const scheme = /^https?:\/\//i;
  const isUrl = (u: string) => scheme.test(u) && URL.canParse(u);
  if (!isUrl(opts.url) || (opts.reference && !isUrl(opts.reference)))
    return {
      ok: false,
      url: opts.url,
      pages: [],
      defects: [],
      unvisited: 0,
      outDir: opts.outDir,
      error: "verify_web needs http(s) URLs",
    };
  const maxPages = opts.maxPages ?? 25;
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const base: WebReport = { ok: false, url: opts.url, pages: [], defects: [], unvisited: 0, outDir: opts.outDir };
  const signal = AbortSignal.any([AbortSignal.timeout(opts.totalMs ?? 600_000), ...(opts.signal ? [opts.signal] : [])]);
  let browser: Browser;
  try {
    browser = await launchChromium();
  } catch (e) {
    const why = e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e);
    return {
      ...base,
      error: `Chromium did not start (${why}). Install it with \`npx playwright install chromium\`; a missing browser is a failed check, not a pass.`,
    };
  }
  // Closing the browser makes the page load in progress fail at once, so a cancel does not wait for it.
  const stop = () => void browser.close().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  try {
    // Reference first, so every page it serves is also visited here (linked or not).
    const ref = opts.reference
      ? await crawl(browser, opts.reference, [], join(opts.outDir, "reference"), maxPages, timeoutMs, signal)
      : undefined;
    const served = (start: string, pages: WebPage[]) => [
      ...new Set(
        pages
          .filter((p) => typeof p.status === "number" && p.status >= 200 && p.status < 300)
          .map((p) => routeOf(start, p.url) + new URL(p.url).search),
      ),
    ];
    const refRoutes = opts.reference && ref ? served(opts.reference, ref.pages) : [];
    const routes = [...new Set([...(opts.routes ?? []), ...refRoutes])];
    const site = await crawl(browser, opts.url, routes, join(opts.outDir, "site"), maxPages, timeoutMs, signal);
    const pages = site.pages;
    const report: WebReport = { ...base, pages, defects: webDefects(pages), unvisited: site.unvisited };
    if (opts.reference && ref) {
      const here = new Set(served(opts.url, pages));
      const missingRoutes = refRoutes.filter((r) => !here.has(r));
      report.reference = { url: opts.reference, pages: ref.pages, missingRoutes };
      for (const r of missingRoutes) report.defects.push(`route ${r} works on the reference but not here`);
    }
    if (signal.aborted) report.error = `${stopReason(signal)} after ${pages.length} page(s)`;
    report.ok = report.defects.length === 0 && !report.error;
    await writeFile(join(opts.outDir, "report.json"), `${JSON.stringify(report, null, 1)}\n`);
    return report;
  } catch (e) {
    if (!signal.aborted) throw e;
    return { ...base, error: stopReason(signal) };
  } finally {
    signal.removeEventListener("abort", stop);
    await browser.close().catch(() => undefined);
  }
}

/** Compact text for the model: verdict, numbered defects, where the screenshots are. */
export function formatWebReport(r: WebReport): string {
  if (r.error && r.pages.length === 0) return `verify_web FAILED: ${r.error}`;
  const lines = [
    `verify_web ${r.ok ? "PASS" : "FAIL"}: ${r.pages.length} page(s) crawled from ${r.url}${r.error ? ` (${r.error})` : ""}`,
  ];
  for (const p of r.pages)
    lines.push(
      `  ${String(p.status).padStart(3)} ${p.url}  console_errors=${p.consoleErrors.length} failed=${p.failedRequests.length}`,
    );
  if (r.unvisited > 0) lines.push(`  ${r.unvisited} more linked page(s) not opened: raise max_pages to include them.`);
  if (r.defects.length > 0) {
    lines.push(`DEFECTS (${r.defects.length}): fix every one, then run verify_web again.`);
    r.defects.slice(0, 25).forEach((d, i) => lines.push(`${i + 1}. ${d}`));
  }
  // Exact paths, one line per page: given "dir/*.png" a small model guessed filenames (seen with qwen4).
  const refByPath = new Map(
    (r.reference?.pages ?? []).map((p) => [routeOf(r.reference?.url ?? p.url, p.url), p] as const),
  );
  lines.push("Screenshots (open these exact files):");
  for (const p of r.pages) {
    const ref = refByPath.get(routeOf(r.url, p.url));
    const files = [p.shots.desktop, p.shots.phone, ref?.shots.desktop ? `reference: ${ref.shots.desktop}` : undefined];
    const present = files.filter((f): f is string => typeof f === "string");
    if (present.length > 0) lines.push(`  ${new URL(p.url).pathname}: ${present.join("  ")}`);
  }
  lines.push(
    r.reference
      ? "Now LOOK: open each page's screenshot next to its reference screenshot (read tool, or delegate to the vision model) and list every visible difference (colours, header, layout, components, results view). 'Matches the reference' needs that list empty."
      : "Now LOOK: open the desktop and phone screenshots (read tool, or delegate to the vision model) and say what is on screen and what is wrong.",
  );
  return lines.join("\n");
}
