/**
 * verify_deploy: prove a deployment from outside the server.
 *
 * DNS resolves, the TLS certificate verifies and is not about to expire, plain HTTP
 * redirects to HTTPS, /healthz and every requested route return 2xx, the service
 * reports the expected commit, it does not describe itself as a stub/mock, and an
 * MCP endpoint (when given) answers `initialize` with serverInfo. Each check is one
 * PASS/FAIL line, so a deploy report can cite exactly what was proven.
 *
 * pi-delivery: allow-stub-text
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { connect } from "node:tls";

export interface DeployCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface VerifyDeployOptions {
  url: string;
  routes?: string[];
  expectCommit?: string;
  mcpUrl?: string;
  /** Health endpoint path (default /healthz). */
  healthPath?: string;
  /** Tailnet/LAN-only service: plain http is acceptable, no TLS or redirect checks. */
  internal?: boolean;
  /** Per request. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DeployReport {
  ok: boolean;
  url: string;
  checks: DeployCheck[];
}

async function fetchStatus(
  url: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  init: RequestInit = {},
): Promise<{ status: number; body: string; location?: string }> {
  const limits = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.any(limits), ...init });
  // A few kilobytes answer every question here; an endless or huge body is not read.
  let body = "";
  const decoder = new TextDecoder();
  try {
    for await (const chunk of res.body ?? []) {
      body += decoder.decode(chunk, { stream: true });
      if (body.length > 200_000) break;
    }
  } catch {
    // cut off: what arrived is judged
  }
  return { status: res.status, body, location: res.headers.get("location") ?? undefined };
}

function tlsInfo(
  host: string,
  port: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ authorized: boolean; error?: string; validTo?: string }> {
  return new Promise((resolve) => {
    const sock = connect(
      { host, port, servername: isIP(host) ? undefined : host, timeout: timeoutMs, rejectUnauthorized: false },
      () => {
        const cert = sock.getPeerCertificate();
        resolve({
          authorized: sock.authorized,
          error: sock.authorizationError ? String(sock.authorizationError) : undefined,
          validTo: cert?.valid_to,
        });
        sock.end();
      },
    );
    const stop = () => sock.destroy(new Error("stopped"));
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    sock.on("close", () => signal?.removeEventListener("abort", stop));
    sock.on("error", (e) => resolve({ authorized: false, error: e.message }));
    sock.on("timeout", () => {
      sock.destroy();
      resolve({ authorized: false, error: "timeout" });
    });
  });
}

export async function verifyDeploy(opts: VerifyDeployOptions): Promise<DeployReport> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  if (!/^https?:\/\//i.test(opts.url) || !URL.canParse(opts.url))
    return { ok: false, url: opts.url, checks: [{ name: "url", ok: false, detail: "needs an http(s) URL" }] };
  const u = new URL(opts.url);
  const host = u.hostname.replace(/^\[|\]$/g, ""); // an IPv6 address stands in brackets
  const healthPath = opts.healthPath ?? "/healthz";
  const checks: DeployCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  try {
    const addrs = await lookup(host, { all: true });
    add("dns", addrs.length > 0, `${u.hostname} -> ${addrs.map((a) => a.address).join(", ")}`);
  } catch (e) {
    add("dns", false, `${u.hostname} does not resolve (${e instanceof Error ? e.message : String(e)})`);
  }

  if (u.protocol === "https:") {
    const t = await tlsInfo(host, Number(u.port || 443), timeoutMs, opts.signal);
    const days = t.validTo ? Math.floor((Date.parse(t.validTo) - Date.now()) / 86_400_000) : -1;
    add(
      "tls",
      t.authorized && days > 7,
      t.authorized ? `valid until ${t.validTo} (${days} days)` : `certificate does not verify: ${t.error ?? "unknown"}`,
    );
    // Plain http lives on port 80; a service on a port of its own has no address to redirect from.
    if (!u.port)
      try {
        const http = await fetchStatus(`http://${u.host}/`, timeoutMs, opts.signal);
        const redirects = http.status >= 300 && http.status < 400 && (http.location ?? "").startsWith("https://");
        add(
          "http->https",
          redirects,
          `http://${u.host}/ answered ${http.status}${http.location ? ` -> ${http.location}` : ""}`,
        );
      } catch (e) {
        add("http->https", false, `http://${u.host}/ unreachable (${e instanceof Error ? e.message : String(e)})`);
      }
  } else if (!opts.internal) {
    add(
      "tls",
      false,
      "URL is not https; a public deployment needs TLS (pass internal=true for a tailnet/LAN-only service)",
    );
  }

  const bodies: string[] = [];
  // Paths resolve under the base URL, so a service mounted at /app/ is probed at /app/healthz.
  const base = new URL(u.pathname.endsWith("/") ? u.toString() : `${u.toString()}/`);
  const under = (p: string) => new URL(p.replace(/^\//, ""), base).toString();
  for (const path of [healthPath, "/", ...(opts.routes ?? [])].filter((p, i, a) => a.indexOf(p) === i)) {
    const target = under(path);
    try {
      const r = await fetchStatus(target, timeoutMs, opts.signal);
      // "/" may legitimately redirect (login, docs); every other named path must answer 2xx.
      const ok = (r.status >= 200 && r.status < 300) || (path === "/" && r.status >= 300 && r.status < 400);
      add(`GET ${path}`, ok, `${r.status}${r.location ? ` -> ${r.location}` : ""}`);
      if (path === healthPath || /version|capabilit|info/.test(path)) bodies.push(r.body.slice(0, 20_000));
    } catch (e) {
      add(`GET ${path}`, false, e instanceof Error ? e.message : String(e));
    }
  }
  for (const extra of ["/version", "/v1/capabilities"]) {
    try {
      const r = await fetchStatus(under(extra), timeoutMs, opts.signal);
      if (r.status < 300) bodies.push(r.body.slice(0, 20_000));
    } catch {
      // optional endpoints
    }
  }
  const selfDescribed = bodies.join("\n");
  if (
    /["']?(mode|backend|implementation|engine|status)["']?\s*[:=]\s*["']?(stub|mock|fake|dummy)\b|\d[\w.]*-(stub|mock|fake)\b|\b(stub|mock|fake) (module|implementation|backend|mode)\b/i.test(
      selfDescribed,
    )
  ) {
    add("no-stub", false, "the service describes itself as a stub or mock in /healthz, /version or capabilities");
  }
  if (opts.expectCommit) {
    const short = opts.expectCommit.slice(0, 7);
    add(
      "commit",
      selfDescribed.includes(short),
      selfDescribed.includes(short)
        ? `reports ${short}`
        : `does not report ${short} in /healthz, /version or /v1/capabilities (expose the git commit so the live code is provable)`,
    );
  }

  if (opts.mcpUrl) {
    try {
      const r = await fetchStatus(opts.mcpUrl, timeoutMs, opts.signal, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "verify_deploy", version: "1" },
          },
        }),
      });
      add(
        "mcp initialize",
        r.body.includes('"serverInfo"'),
        `${opts.mcpUrl} answered ${r.status}${r.body.includes('"serverInfo"') ? "" : " without serverInfo"}`,
      );
    } catch (e) {
      add("mcp initialize", false, `${opts.mcpUrl}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (opts.signal?.aborted) add("completed", false, "stopped before every check ran");
  return { ok: checks.every((c) => c.ok), url: opts.url, checks };
}

export function formatDeployReport(r: DeployReport): string {
  const lines = [`verify_deploy ${r.ok ? "PASS" : "FAIL"} for ${r.url}`];
  for (const c of r.checks) lines.push(`${c.ok ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
  if (!r.ok)
    lines.push("Fix every FAIL through the repository and the service's deploy path, then run verify_deploy again.");
  return lines.join("\n");
}
