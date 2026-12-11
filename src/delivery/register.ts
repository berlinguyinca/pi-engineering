/**
 * Pi wiring for the delivery gate (docs/usage.md, "Delivery gate"). It guides, it never
 * blocks: the goal is autonomous work done right.
 *
 *  - before_agent_start: classify the prompt (classify.ts) and read the project profile
 *    (project.ts); a delivery task gets a short brief that defines "done".
 *  - tool_call: delivery guards (guards.ts) note risky moves; record what changed.
 *  - tool_result: the call runs as asked, and the guard's one-line correction is appended
 *    to its result, where the model reads it at the moment of the mistake. Builds, test
 *    runs and pushes are recorded with their outcome.
 *  - agent_before_settle: completion gate (gate.ts). A "done" before the build, the local
 *    tests and (when pushed) CI passed after the last change sends the agent back to work
 *    with the next steps (at most maxRounds per turn); then the operator is told plainly
 *    that completion is NOT verified.
 *  - tools: verify_web, verify_deploy, verify_stubs, verify_ci. Only these (and real
 *    build/test runs) produce evidence; the model cannot mark anything verified by saying so.
 *
 * audit_only (opt-in; guide is the default) only records what guide would have said, and shows the operator
 * a one-line notice, without changing anything the agent sees.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { extractWriteTargets, stripShellData } from "../guard/shellTargets.ts";
import { DELIVERY_VERIFY_TOOLS, applyToolProfile, currentToolProfile } from "../tools/leanTools.ts";
import { registerToolsTolerant } from "../tools/registration.ts";
import { classifyPrompt } from "./classify.ts";
import type { DeliveryGateConfig } from "./config.ts";
import { DeliveryState, evaluateSettle, gateMessage, operatorNotice } from "./gate.ts";
import { checkToolCall } from "./guards.ts";
import { detectProject } from "./project.ts";
import { formatStubReport, scanStubs } from "./stubScan.ts";
import { formatCiReport, verifyCi } from "./verifyCi.ts";
import { formatDeployReport, verifyDeploy } from "./verifyDeploy.ts";
import { formatWebReport, routeOf, verifyWeb } from "./verifyWeb.ts";

const WEB_FILE = /\.(html?|css|scss|sass|less|tsx|jsx|vue|svelte)$|(^|\/)(static|templates|public|frontend|web)\//i;
/**
 * `cmd || anything` exits 0 when cmd fails (`pytest || echo "no pytest"` was taken as a
 * passing run by qwen4 in dogfood), unless the fallback itself fails (`|| exit 1`, `|| false`).
 * A trailing `; true` / `; exit 0` masks the same way.
 */
function masksFailure(code: string): boolean {
  for (const m of code.matchAll(/\|\|\s*([^;&|\n]*)/g)) {
    if (!/^(exit\s+[1-9]\d*|false)\b/.test((m[1] ?? "").trim())) return true;
  }
  return /;\s*(true|:|exit 0)\s*$/.test(code);
}

/**
 * A real test run: the runner is the command word of a segment, its failure is not
 * masked (`|| true`, `; true`) or swallowed by a pipe without pipefail, and it does not
 * merely list tests. `pip install pytest` and `cat pytest.ini` are not test runs.
 */
export function isTestRun(command: string): boolean {
  const code = stripShellData(command);
  if (masksFailure(code)) return false;
  if (/--collect-only|--co\b|--list\b|--listTests|--dry-run/.test(code)) return false;
  const pipefail = /set\s+-[a-z]*o\s+pipefail|set\s+-o\s+pipefail/.test(code);
  for (const seg of code.split(/&&|;|\n/)) {
    // `|| exit 1` keeps the failure (masksFailure rejected every other fallback); drop it before splitting pipes.
    const pipes = seg.replace(/\|\|[^|]*$/, "").split(/\|/);
    const first = (pipes[0] ?? "")
      .trim()
      .replace(/^(\w+=\S+\s+)*(uv run |poetry run |pdm run |npx |timeout \d+\S* |env \S+=\S+ )*/, "");
    if (!TEST_CMD_HEAD.test(first)) continue;
    if (pipes.length > 1 && !pipefail) return false;
    return true;
  }
  return false;
}
const TEST_CMD_HEAD =
  /^(python3? -m )?(pytest|unittest|go test|cargo (test|nextest)|npm (run )?test|pnpm (run )?test|yarn test|vitest|jest|playwright test|node --test|mvn\b[^;&|]*\b(test|verify)\b|\.?\/?gradlew?\b[^;&|]*\btest\b|sbt\b[^;&|]*\btest\b|make (test|check|e2e)|tox|nox|bun test|deno test)\b/;

/** Source code and build definitions: changing these requires a fresh build and test run. */
const CODE_FILE =
  /\.(py|pyi|ts|tsx|mts|cts|js|mjs|cjs|jsx|go|rs|scala|sc|java|kt|kts|rb|php|cs|c|cc|cpp|h|hpp|swift|vue|svelte)$|(^|\/)(package\.json|tsconfig[^/]*\.json|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(\.kts)?|build\.sbt|pyproject\.toml|setup\.py|requirements[^/]*\.txt)$/;

/**
 * A compile/typecheck step. Test runs of compiled languages (cargo/go/mvn/gradle/sbt
 * test) compile too and also count as a build.
 */
export function isBuildRun(command: string): boolean {
  const code = stripShellData(command);
  if (masksFailure(code)) return false;
  return code.split(/&&|;|\n/).some((seg) => {
    const first = seg.trim().replace(/^(\w+=\S+\s+)*(npx |uv run |timeout \d+\S* )*/, "");
    return BUILD_CMD_HEAD.test(first) && (!/\|/.test(seg.replace(/\|\|/g, "")) || /pipefail/.test(code));
  });
}
const BUILD_CMD_HEAD =
  /^(tsc\b|npm (run )?(build|typecheck|compile|check)\b|pnpm (run )?(build|typecheck)\b|yarn (build|typecheck)\b|cargo (build|check|test|nextest)\b|go (build|vet|test)\b|mvn\b[^;&|]*\b(compile|package|verify|install|test)\b|\.?\/?gradlew?\b[^;&|]*\b(build|assemble|compileJava|compileKotlin|test)\b|sbt\b[^;&|]*\b(compile|test)\b|make( build| all)?\s*$|python3? -m (compileall|py_compile|mypy|pyright)\b|mypy\b|pyright\b)/;

const PUSH_CMD = /\bgit\s+(-C\s+\S+\s+)?push\b|\bgh\s+pr\s+create\b|\bherdr-eng\s+ship\b/;

const DEPLOY_CMD =
  /\b(systemctl\s+(--\S+\s+)*(restart|start|reload|enable)|deploy(\.sh)?\b|kubectl\s+(apply|rollout|set)|helm\s+(install|upgrade)|docker\s+(push|compose\s+up|stack\s+deploy)|certbot|change-resource-record-sets|nginx\s+-s\s+reload|ansible-playbook)/i;

const BRIEF = [
  "Delivery task. Work autonomously; pi-engineering checks completion against evidence, not your words.",
  "Done means, after your last change: it compiles, ALL local tests pass, and if you pushed, CI passes (verify_ci).",
  "1. Write ACCEPTANCE.md first: one row per deliverable in the request, each with the command that proves it.",
  "2. Real dependencies only. Never write a stub/mock/stand-in into shipped code; install the right runtime or tool yourself.",
  "Never guess an API path, query, field or flag: read it from the code that calls or serves it, then its docs, then the web app's requests.",
  "3. Web UI: call verify_web (routes = every page asked for, reference = the site to match) and look at the screenshots.",
  "4. Deploy through the existing path from a merged PR; then call verify_deploy and verify_stubs (host + deployed path).",
  "5. Finish with a table: criterion | result | evidence (build, tests, CI included). Say NOT DONE if any row lacks evidence.",
].join("\n");

interface PiLike {
  on(event: string, handler: (event: never, ctx: never) => unknown): unknown;
  registerTool(tool: { name: string }): void;
  getAllTools?(): Array<{ name: string }>;
  getActiveTools?(): string[];
  setActiveTools?(names: string[]): void;
}

/**
 * Declare the verify_* tools once the conversation is a delivery task (lean mode registers them
 * deferred, see leanTools.ts). Only adds: every other active tool stays, in order. Returns the
 * names it added.
 */
export function activateVerifyTools(pi: PiLike, registered: ReadonlySet<string>): string[] {
  if (!pi.getActiveTools || !pi.setActiveTools) return [];
  const active = pi.getActiveTools();
  const add = DELIVERY_VERIFY_TOOLS.filter((name) => registered.has(name) && !active.includes(name));
  if (add.length > 0) pi.setActiveTools([...active, ...add]);
  return add;
}

interface UiCtx {
  cwd?: string;
  ui?: { notify?(message: string, type?: "info" | "warning" | "error"): void };
}

type Msg = { role?: string; content?: unknown };

export function lastAssistantText(messages: Msg[] | undefined): string {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = (messages as Msg[])[i];
    if (m?.role !== "assistant") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .filter(
          (c): c is { type: string; text: string } =>
            typeof c === "object" && c !== null && (c as { type?: string }).type === "text",
        )
        .map((c) => c.text)
        .join("\n");
    }
    return "";
  }
  return "";
}

export interface DeliveryGateHandle {
  state: DeliveryState;
}

export function registerDeliveryGate(
  pi: PiLike,
  config: DeliveryGateConfig,
  cwd: () => string = () => process.cwd(),
): DeliveryGateHandle | undefined {
  if (config.mode === "off") return undefined;
  const state = new DeliveryState();
  /** verify_* tools that registered (registerToolsTolerant may skip one); filled below. */
  const verifyRegistered = new Set<string>();
  const guide = config.mode === "guide";
  const log = async (record: Record<string, unknown>) => {
    try {
      await mkdir(dirname(config.logPath), { recursive: true });
      await appendFile(
        config.logPath,
        `${JSON.stringify({ ts: new Date().toISOString(), mode: config.mode, cwd: cwd(), ...record })}\n`,
      );
    } catch {
      // the log is diagnostic; a failed write never changes a verdict
    }
  };

  pi.on("before_agent_start", (async (event: { prompt?: string }) => {
    const cls = classifyPrompt(event.prompt ?? "");
    state.onPrompt(cls, event.prompt ?? "");
    state.project = detectProject(cwd());
    if (cls.delivery)
      await log({
        event: "classified",
        reasons: cls.reasons,
        web: cls.web,
        deploy: cls.deploy,
        project: state.project,
      });
    if (guide && state.delivery.delivery) {
      const added = activateVerifyTools(pi, verifyRegistered);
      if (added.length > 0) await log({ event: "verify_tools_declared", tools: added });
      return { message: { customType: "pi-engineering:delivery-brief", content: BRIEF, display: false } };
    }
    return undefined;
  }) as never);

  // Evidence is ordered by when a tool was CALLED: with parallel tool execution a
  // result can arrive after a later call's mutation, and must not count for it.
  const callSeq = new Map<string, number>();
  /** Guard corrections waiting for their call's result, by toolCallId. */
  const guidance = new Map<string, string>();
  // /new and /resume are new episodes: stale pushes, prod edits, stub findings and the sticky
  // delivery classification of an earlier session must not steer an unrelated one.
  pi.on("session_start", (() => {
    state.reset();
    callSeq.clear();
    guidance.clear();
  }) as never);
  const seqOf = (id: unknown): number => {
    const s = typeof id === "string" ? callSeq.get(id) : undefined;
    if (typeof id === "string") callSeq.delete(id);
    return s ?? state.nextSeq();
  };

  pi.on("tool_call", (async (event: { toolCallId?: string; toolName: string; input?: Record<string, unknown> }) => {
    const seq = state.nextSeq();
    if (event.toolCallId) callSeq.set(event.toolCallId, seq);
    const tool = String(event.toolName);
    const input = event.input ?? {};
    const findings = checkToolCall(tool, input);
    // Nothing is blocked: the call runs, and what it did wrong is tracked until fixed.
    for (const f of findings) {
      if (f.rule === "DG-STUB") state.recordStub(seq, f);
      if (f.rule === "DG-PROD-EDIT") state.recordProdEdit(seq, f);
    }
    if (findings.length > 0) {
      await log({
        event: guide ? "guided" : "would_guide",
        tool,
        rules: findings.map((f) => f.rule),
        evidence: findings.map((f) => f.evidence),
      });
      if (guide && event.toolCallId)
        guidance.set(event.toolCallId, findings.map((f) => `Delivery guidance (${f.rule}): ${f.reason}`).join("\n"));
    }
    // Record what this call changes, so later evidence must postdate it.
    if (tool === "write" || tool === "edit") {
      const path = String(input.path ?? input.file_path ?? "");
      state.recordMutation(seq, { web: WEB_FILE.test(path), code: CODE_FILE.test(path) });
    } else if (tool === "bash" && typeof input.command === "string") {
      const command = input.command;
      state.noteUrls(command);
      const code = stripShellData(command);
      const deploy =
        DEPLOY_CMD.test(code) || (/\b(ssh|scp|rsync)\b/.test(code) && /\b(sudo|cp|mv|install|tee|>)\b/.test(code));
      let writes: string[] = [];
      try {
        writes = extractWriteTargets(command);
      } catch {
        writes = [];
      }
      const realWrites = writes.filter((w) => !/^\/(tmp|private\/tmp|dev)\//.test(w));
      if (deploy || realWrites.length > 0)
        state.recordMutation(seq, {
          deploy,
          web: realWrites.some((w) => WEB_FILE.test(w)),
          code: realWrites.some((w) => CODE_FILE.test(w)),
        });
    }
    return undefined;
  }) as never);

  pi.on("tool_result", ((event: {
    toolCallId?: string;
    toolName: string;
    input?: Record<string, unknown>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  }) => {
    const seq = seqOf(event.toolCallId);
    if (event.toolName === "bash") {
      const command = String(event.input?.command ?? "");
      const summary = `\`${command.slice(0, 100)}\` ${event.isError ? "failed" : "passed"}`;
      if (isBuildRun(command)) state.recordCheck({ kind: "build", seq, ok: !event.isError, summary });
      if (isTestRun(command)) state.recordCheck({ kind: "test", seq, ok: !event.isError, summary });
      if (!event.isError && PUSH_CMD.test(stripShellData(command))) state.recordPush(seq);
    }
    const note = event.toolCallId ? guidance.get(event.toolCallId) : undefined;
    if (!note) return undefined;
    guidance.delete(event.toolCallId as string);
    return {
      content: [...(event.content ?? []), { type: "text", text: `\n${note}` }],
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  }) as never);

  pi.on("agent_before_settle", (async (
    event: { outcome?: string; entries?: unknown[]; context?: { llmMessages?: Msg[]; contextMessages?: Msg[] } },
    ctx: UiCtx,
  ) => {
    // Aborted or failed runs belong to the recovery handlers, not the completion gate.
    if (event.outcome !== undefined && event.outcome !== "completed") return undefined;
    // BoundaryContextPreview.llmMessages (pi agent-session); contextMessages carries the same
    // assistant turns, so a host that omits one still feeds the gate.
    const text = lastAssistantText(event.context?.llmMessages) || lastAssistantText(event.context?.contextMessages);
    const v = evaluateSettle(state, text);
    if (v.pass) return undefined;
    const canPush = guide && state.roundsThisTurn < config.maxRounds;
    await log({
      event: canPush ? "reprompt" : guide ? "gave_up" : "would_reprompt",
      claim: v.claim,
      asked: v.askedPermission,
      problems: v.problems,
      round: state.roundsThisTurn + 1,
    });
    if (canPush) {
      state.roundsThisTurn += 1;
      return {
        entries: [
          ...(event.entries ?? []),
          {
            type: "custom_message",
            customType: "pi-engineering:delivery-gate",
            content: gateMessage(v, state.roundsThisTurn, config.maxRounds),
            display: true,
          },
        ],
        continue: true,
      };
    }
    ctx?.ui?.notify?.(operatorNotice(v, config.mode), "warning");
    if (guide) {
      return {
        entries: [
          ...(event.entries ?? []),
          {
            type: "custom_message",
            customType: "pi-engineering:delivery-gate",
            content: `${operatorNotice(v, config.mode)}\nOpen items:\n${v.next.map((n, i) => `${i + 1}. ${n}`).join("\n")}`,
            display: true,
          },
        ],
      };
    }
    return undefined;
  }) as never);

  // Next to the decision log, not inside the user's repository (which may not ignore .pi-eng/).
  const outRoot = () => join(dirname(config.logPath), "verify", new Date().toISOString().replace(/[:.]/g, "-"));
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

  // Lean mode registers these deferred: callable from codemode, declared to the model only once
  // the conversation is a delivery task (activateVerifyTools in before_agent_start).
  const verifyOutcome = registerToolsTolerant(
    pi,
    applyToolProfile(
      [
        defineTool({
          name: "verify_web",
          label: "Verify web",
          description:
            "Open a website in a real browser: crawl every page and the routes you name, report HTTP errors, console errors and failed API calls, and save desktop+phone screenshots (optionally next to a reference site). Use after building, changing or deploying any web UI, before saying it works.",
          parameters: Type.Object({
            url: Type.String({ description: "Start URL (deployed site or the local server you started)" }),
            routes: Type.Optional(
              Type.Array(Type.String(), { description: 'Paths the request requires, e.g. ["/compare", "/batch"]' }),
            ),
            reference: Type.Optional(Type.String({ description: "URL of the site this one must match" })),
            max_pages: Type.Optional(Type.Number({ description: "Crawl limit (default 25)" })),
          }),
          async execute(id, params) {
            const r = await verifyWeb({
              url: String(params.url),
              // The request's own paths are always checked, whatever the model passes.
              routes: [...new Set([...((params.routes as string[] | undefined) ?? []), ...state.delivery.routes])],
              reference: params.reference as string | undefined,
              maxPages: params.max_pages as number | undefined,
              outDir: outRoot(),
            });
            state.recordCheck({
              kind: "web",
              seq: callSeq.get(id) ?? state.nextSeq(),
              ok: r.ok,
              summary: r.error ?? `${r.defects.length} defect(s)`,
              target: r.url,
              covered: r.pages
                .filter((p) => typeof p.status === "number" && p.status >= 200 && p.status < 300)
                .map((p) => routeOf(r.url, p.url)),
            });
            await log({ event: "check", kind: "web", ok: r.ok, url: r.url, defects: r.defects.length });
            return text(formatWebReport(r));
          },
        }),
        defineTool({
          name: "verify_deploy",
          label: "Verify deploy",
          description:
            "Prove a deployment from outside: DNS, TLS, HTTP->HTTPS redirect, /healthz and every route, the deployed git commit, no stub self-description, and MCP initialize. Use after every deploy, before saying anything is deployed or live.",
          parameters: Type.Object({
            url: Type.String({ description: "Public base URL, e.g. https://svc.metabolomics.us" }),
            routes: Type.Optional(Type.Array(Type.String(), { description: "Paths that must return 2xx" })),
            expect_commit: Type.Optional(Type.String({ description: "Git SHA that should be live" })),
            mcp_url: Type.Optional(Type.String({ description: "MCP endpoint, if the service has one" })),
            health_path: Type.Optional(Type.String({ description: "Health endpoint path (default /healthz)" })),
            internal: Type.Optional(
              Type.Boolean({ description: "Tailnet/LAN-only service on plain http: skip the TLS and redirect checks" }),
            ),
          }),
          async execute(id, params) {
            const r = await verifyDeploy({
              url: String(params.url),
              routes: params.routes as string[] | undefined,
              expectCommit: params.expect_commit as string | undefined,
              mcpUrl: params.mcp_url as string | undefined,
              healthPath: params.health_path as string | undefined,
              internal: params.internal === true,
            });
            const failed = r.checks.filter((c) => !c.ok).map((c) => c.name);
            state.recordCheck({
              kind: "deploy",
              seq: callSeq.get(id) ?? state.nextSeq(),
              ok: r.ok,
              summary: failed.length ? `failed: ${failed.join(", ")}` : "all checks passed",
              target: r.url,
              commit: r.checks.some((c) => c.name === "commit" && c.ok),
            });
            await log({ event: "check", kind: "deploy", ok: r.ok, url: r.url, failed });
            return text(formatDeployReport(r));
          },
        }),
        defineTool({
          name: "verify_stubs",
          label: "Verify no stubs",
          description:
            "Scan shipped code for stand-ins (stub/mock/fake modules, 'for now' hard-coding). Run it on the repository AND, with host, on the directory the deployed service runs from.",
          parameters: Type.Object({
            path: Type.String({ description: "Directory to scan (on the remote host when host is given)" }),
            host: Type.Optional(Type.String({ description: "ssh host of the deployed service" })),
          }),
          async execute(id, params) {
            const r = await scanStubs({ path: String(params.path), host: params.host as string | undefined });
            state.recordCheck({
              kind: "stubs",
              seq: callSeq.get(id) ?? state.nextSeq(),
              ok: r.ok,
              summary: r.error ?? `${r.hits.length} hit(s) in ${r.where}`,
              target: r.where,
            });
            await log({ event: "check", kind: "stubs", ok: r.ok, where: r.where, hits: r.hits.length });
            return text(formatStubReport(r));
          },
        }),
        defineTool({
          name: "verify_ci",
          label: "Verify CI",
          description:
            "Wait for the pull request's CI checks (Woodpecker, GitHub Actions, ...) to finish and report each one. Call it after every push: work that was pushed is not done until CI passes.",
          parameters: Type.Object({
            pr: Type.Optional(
              Type.String({ description: "PR number, URL or branch (default: the current branch's PR)" }),
            ),
            timeout_minutes: Type.Optional(
              Type.Number({ description: "How long to wait for pending checks (default 30)" }),
            ),
          }),
          async execute(id, params, signal) {
            const minutes = typeof params.timeout_minutes === "number" ? params.timeout_minutes : 30;
            const r = await verifyCi({
              cwd: cwd(),
              pr: params.pr as string | undefined,
              timeoutMs: Math.max(1, minutes) * 60_000,
              signal: signal as AbortSignal | undefined,
            });
            const failed = r.checks.filter((c) => c.bucket !== "pass" && c.bucket !== "skipping").map((c) => c.name);
            state.recordCheck({
              kind: "ci",
              seq: callSeq.get(id) ?? state.nextSeq(),
              ok: r.ok,
              summary:
                r.error ?? (failed.length ? `not passing: ${failed.join(", ")}` : `${r.checks.length} check(s) passed`),
              target: r.target,
            });
            await log({ event: "check", kind: "ci", ok: r.ok, target: r.target, failed });
            return text(formatCiReport(r));
          },
        }),
      ] as never,
      currentToolProfile(),
    ) as never,
  );
  for (const name of verifyOutcome.registered) verifyRegistered.add(name);
  return { state };
}
