/**
 * The verify_* tools (docs/usage.md, "Verify tools"): checks whose verdict comes from looking at
 * the thing itself. Each result carries a `VerifyDetails`, so a hook can read the verdict from
 * `tool_result` without parsing the text.
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatStubReport, scanStubs } from "./stubScan.ts";
import { type CiStatus, formatCiReport, verifyCi } from "./verifyCi.ts";
import { formatDeployReport, verifyDeploy } from "./verifyDeploy.ts";
import { formatWebReport, routeOf, verifyWeb } from "./verifyWeb.ts";

export interface VerifyDetails {
  check: "web" | "deploy" | "stubs" | "ci";
  status: CiStatus;
  target: string;
  /** verify_web: routes that answered 2xx. */
  routes?: string[];
  /** verify_deploy: the expected commit is live. */
  commit?: boolean;
}

function result(text: string, details: VerifyDetails) {
  return { content: [{ type: "text" as const, text }], details };
}
const verdict = (ok: boolean): CiStatus => (ok ? "pass" : "fail");
const optional = Type.Optional;

export function buildVerifyTools(outRoot = join(homedir(), ".pi", "pi-engineering", "verify")) {
  return [
    defineTool({
      name: "verify_web",
      label: "Verify web",
      description:
        "Open a website in a real browser: every reachable page and the routes you name. Reports HTTP errors, console errors and failed requests, and saves desktop and phone screenshots. Use after building or changing a web UI, before saying it works.",
      parameters: Type.Object({
        url: Type.String({ description: "Start URL (the deployed site or your local server)" }),
        routes: optional(Type.Array(Type.String(), { description: 'Paths that must load, e.g. ["/compare"]' })),
        reference: optional(Type.String({ description: "URL of the site this one must match" })),
        max_pages: optional(Type.Number({ minimum: 1, description: "Crawl limit (default 25)" })),
      }),
      async execute(_id, params, signal) {
        const r = await verifyWeb({
          url: params.url,
          routes: params.routes,
          reference: params.reference,
          maxPages: params.max_pages,
          outDir: join(outRoot, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 4)}`),
          signal,
        });
        const loaded = r.pages.filter((p) => typeof p.status === "number" && p.status >= 200 && p.status < 300);
        return result(formatWebReport(r), {
          check: "web",
          status: verdict(r.ok),
          target: r.url,
          routes: loaded.map((p) => routeOf(r.url, p.url)),
        });
      },
    }),
    defineTool({
      name: "verify_deploy",
      label: "Verify deploy",
      description:
        "Check a deployment from outside: DNS, TLS, HTTPS redirect, health and every route, the live git commit, and MCP initialize. Use after a deploy, before saying it is live.",
      parameters: Type.Object({
        url: Type.String({ description: "Public base URL" }),
        routes: optional(Type.Array(Type.String(), { description: "Paths that must return 2xx" })),
        expect_commit: optional(Type.String({ minLength: 7, description: "Git SHA that should be live" })),
        mcp_url: optional(Type.String({ description: "MCP endpoint, if the service has one" })),
        health_path: optional(Type.String({ description: "Default /healthz" })),
        internal: optional(Type.Boolean({ description: "Private-network service on plain http: no TLS checks" })),
      }),
      async execute(_id, params, signal) {
        const r = await verifyDeploy({
          url: params.url,
          routes: params.routes,
          expectCommit: params.expect_commit,
          mcpUrl: params.mcp_url,
          healthPath: params.health_path,
          internal: params.internal,
          signal,
        });
        return result(formatDeployReport(r), {
          check: "deploy",
          status: verdict(r.ok),
          target: r.url,
          commit: r.checks.some((c) => c.name === "commit" && c.ok),
        });
      },
    }),
    defineTool({
      name: "verify_stubs",
      label: "Verify no stubs",
      description:
        "Scan shipped code for stand-ins (stub or mock modules, 'for now' hard-coding). Run it on the repository and, with host, on the directory the deployed service runs from.",
      parameters: Type.Object({
        path: Type.String({ description: "Directory to scan (on the host when host is given)" }),
        host: optional(Type.String({ description: "ssh host of the deployed service" })),
      }),
      async execute(_id, params, signal, _onUpdate, ctx) {
        const path = params.host ? params.path : resolve(ctx.cwd, params.path);
        const r = await scanStubs({ path, host: params.host, signal });
        const status = r.error ? "unknown" : verdict(r.ok);
        return result(formatStubReport(r), { check: "stubs", status, target: r.where });
      },
    }),
    defineTool({
      name: "verify_ci",
      label: "Verify CI",
      description:
        "Wait for the pull request's CI checks to finish and report each one. Use after a push: pushed work is not done until CI passes.",
      parameters: Type.Object({
        pr: optional(Type.String({ description: "PR number, URL or branch (default: this branch's PR)" })),
        timeout_minutes: optional(Type.Number({ minimum: 1, description: "Default 30" })),
      }),
      async execute(_id, params, signal, _onUpdate, ctx) {
        const r = await verifyCi({
          cwd: ctx.cwd,
          pr: params.pr,
          timeoutMs: (params.timeout_minutes ?? 30) * 60_000,
          signal,
        });
        return result(formatCiReport(r), { check: "ci", status: r.status, target: r.target });
      },
    }),
  ];
}
