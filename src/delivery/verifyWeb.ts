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

export interface WebPage {
  url: string;
  status: number | string;
  consoleErrors: string[];
  failedRequests: string[];
  title: string;
  textChars: number;
  shots: { desktop?: string; phone?: string };
}

export interface WebReport {
  ok: boolean;
  url: string;
  pages: WebPage[];
  defects: string[];
  reference?: { url: string; pages: WebPage[]; missingRoutes: string[] };
  outDir: string;
  error?: string;
}

export interface VerifyWebOptions {
  url: string;
  routes?: string[];
  reference?: string;
  maxPages?: number;
  outDir: string;
  timeoutMs?: number;
}

const VIEWPORTS = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const;

function slug(u: string): string {
  const p = new URL(u);
  return `${(p.pathname.replace(/^\/+|\/+$/g, "") || "index") + (p.search ? `_${p.search.slice(1)}` : "")}`
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .slice(0, 80);
}

type Browser = import("playwright").Browser;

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

async function crawl(
  browser: Browser,
  start: string,
  routes: string[],
  outDir: string,
  maxPages: number,
  timeoutMs: number,
): Promise<WebPage[]> {
  await mkdir(outDir, { recursive: true });
  const origin = new URL(start).origin;
  // Routes resolve under the start URL, so a site mounted at /app/ is checked at /app/about.
  const queue = [start, ...routes.map((r) => routeUrl(start, r))];
  const seen = new Set<string>();
  const pages: WebPage[] = [];
  while (queue.length > 0 && seen.size < maxPages) {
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
      const ctx = await browser.newContext({ viewport });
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
      try {
        // "load", then a short best-effort idle: SSE/websocket/polling apps never reach networkidle.
        const resp = await pg.goto(url, { waitUntil: "load", timeout: timeoutMs });
        await pg.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
        if (name === "desktop") {
          page.status = resp?.status() ?? "no response";
          page.title = await pg.title();
          page.textChars = (await pg.innerText("body").catch(() => "")).trim().length;
          const links = await pg.$$eval("a[href]", (els) => els.map((e) => (e as unknown as { href: string }).href));
          for (const l of links) {
            try {
              const u = new URL(l);
              if (u.origin === origin && (u.protocol === "http:" || u.protocol === "https:")) queue.push(u.toString());
            } catch {
              // not a URL
            }
          }
        }
        const shot = join(outDir, `${slug(url)}.${name}.png`);
        await pg.screenshot({ path: shot, fullPage: true });
        page.shots[name] = shot;
      } catch (e) {
        if (name === "desktop")
          page.status = `ERROR ${e instanceof Error ? (e.message.split("\n")[0] ?? "").slice(0, 200) : String(e)}`;
      } finally {
        await ctx.close();
      }
    }
    page.failedRequests = [...new Set(page.failedRequests)];
    pages.push(page);
  }
  return pages;
}

export function webDefects(pages: WebPage[]): string[] {
  const out: string[] = [];
  for (const p of pages) {
    const ok = typeof p.status === "number" && p.status >= 200 && p.status < 300;
    if (!ok) out.push(`${p.url}: status ${p.status}`);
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
  if (!scheme.test(opts.url) || (opts.reference && !scheme.test(opts.reference)))
    return {
      ok: false,
      url: opts.url,
      pages: [],
      defects: [],
      outDir: opts.outDir,
      error: "verify_web needs http(s) URLs",
    } as WebReport;
  const maxPages = opts.maxPages ?? 25;
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const base: WebReport = { ok: false, url: opts.url, pages: [], defects: [], outDir: opts.outDir };
  let chromium: typeof import("playwright").chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    return {
      ...base,
      error:
        "playwright is not installed. Install it (npm i playwright && npx playwright install chromium); a missing browser is a failed check, not a pass.",
    };
  }
  let browser: Browser;
  try {
    browser = await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
  } catch (e) {
    return {
      ...base,
      error: `Chromium did not launch (${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}). Run \`npx playwright install chromium\`.`,
    };
  }
  try {
    // Reference first, so every page it serves is also visited here (linked or not).
    const refPages = opts.reference
      ? await crawl(browser, opts.reference, [], join(opts.outDir, "reference"), maxPages, timeoutMs)
      : [];
    const is2xx = (p: WebPage) => typeof p.status === "number" && p.status >= 200 && p.status < 300;
    const refPaths = [...new Set(refPages.filter(is2xx).map((p) => new URL(p.url).pathname + new URL(p.url).search))];
    const routes = [...new Set([...(opts.routes ?? []), ...refPaths])];
    const pages = await crawl(
      browser,
      opts.url,
      routes,
      join(opts.outDir, "site"),
      maxPages + refPaths.length,
      timeoutMs,
    );
    const report: WebReport = { ...base, pages, defects: webDefects(pages) };
    if (opts.reference) {
      const okHere = new Set(pages.filter(is2xx).map((p) => new URL(p.url).pathname + new URL(p.url).search));
      const missing = refPaths.filter((r) => !okHere.has(r));
      report.reference = { url: opts.reference, pages: refPages, missingRoutes: missing };
      for (const r of missing) report.defects.push(`route ${r} works on the reference but not here`);
    }
    report.ok = report.defects.length === 0;
    await writeFile(join(opts.outDir, "report.json"), `${JSON.stringify(report, null, 1)}\n`);
    return report;
  } finally {
    await browser.close();
  }
}

/** Compact text for the model: verdict, numbered defects, where the screenshots are. */
export function formatWebReport(r: WebReport): string {
  if (r.error) return `verify_web FAILED: ${r.error}`;
  const lines = [`verify_web ${r.ok ? "PASS" : "FAIL"}: ${r.pages.length} page(s) crawled from ${r.url}`];
  for (const p of r.pages)
    lines.push(
      `  ${String(p.status).padStart(3)} ${p.url}  console_errors=${p.consoleErrors.length} failed=${p.failedRequests.length}`,
    );
  if (r.defects.length > 0) {
    lines.push(`DEFECTS (${r.defects.length}) — fix every one, then run verify_web again:`);
    r.defects.slice(0, 25).forEach((d, i) => lines.push(`${i + 1}. ${d}`));
  }
  // Exact paths, one line per page: given "dir/*.png" a small model guessed filenames (dogfood, qwen4).
  const refByPath = new Map((r.reference?.pages ?? []).map((p) => [new URL(p.url).pathname, p] as const));
  lines.push("Screenshots (open these exact files):");
  for (const p of r.pages) {
    const ref = refByPath.get(new URL(p.url).pathname);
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
