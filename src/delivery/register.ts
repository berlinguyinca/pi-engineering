/**
 * Pi wiring for the delivery gate (docs/usage.md, "Delivery gate").
 *
 *  - before_agent_start: classify the prompt (classify.ts); a delivery task in enforce
 *    mode gets a six-line brief naming the verify tools.
 *  - tool_call: delivery guards (guards.ts); record what changed.
 *  - tool_result: a test run's outcome counts as evidence.
 *  - agent_before_settle: completion gate (gate.ts). In enforce mode an unbacked
 *    "done" sends the agent back with a numbered list (at most maxRounds per turn),
 *    then the operator is told plainly that completion is NOT verified.
 *  - tools: verify_web, verify_deploy, verify_stubs. Only these (and real test runs)
 *    produce evidence; the model cannot mark anything verified by saying so.
 *
 * audit_only (the default) records every would-block / would-re-prompt decision to the
 * JSONL log and shows the operator a one-line notice, without changing what the agent does.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { extractWriteTargets, stripShellData } from "../guard/shellTargets.ts";
import { registerToolsTolerant } from "../tools/registration.ts";
import { classifyPrompt } from "./classify.ts";
import type { DeliveryGateConfig } from "./config.ts";
import { DeliveryState, evaluateSettle, gateMessage, operatorNotice } from "./gate.ts";
import { checkToolCall } from "./guards.ts";
import { formatStubReport, scanStubs } from "./stubScan.ts";
import { formatDeployReport, verifyDeploy } from "./verifyDeploy.ts";
import { formatWebReport, routeOf, verifyWeb } from "./verifyWeb.ts";

const WEB_FILE = /\.(html?|css|scss|sass|less|tsx|jsx|vue|svelte)$|(^|\/)(static|templates|public|frontend|web)\//i;
/**
 * A real test run: the runner is the command word of a segment, its failure is not
 * masked (`|| true`, `; true`) or swallowed by a pipe without pipefail, and it does not
 * merely list tests. `pip install pytest` and `cat pytest.ini` are not test runs.
 */
export function isTestRun(command: string): boolean {
  const code = stripShellData(command);
  if (/\|\|\s*(true|:|exit 0)\b|;\s*(true|exit 0)\s*$/.test(code)) return false;
  if (/--collect-only|--co\b|--list\b|--listTests|--dry-run/.test(code)) return false;
  const pipefail = /set\s+-[a-z]*o\s+pipefail|set\s+-o\s+pipefail/.test(code);
  for (const seg of code.split(/&&|;|\n/)) {
    const pipes = seg.split(/\|(?!\|)/);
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
  /^(python3? -m )?(pytest|go test|cargo (test|nextest)|npm (run )?test|pnpm (run )?test|yarn test|vitest|jest|playwright test|node --test|mvn\b[^;&|]*\b(test|verify)\b|\.?\/?gradlew?\b[^;&|]*\btest\b|sbt\b[^;&|]*\btest\b|make (test|check|e2e)|tox|nox|bun test|deno test)\b/;

const DEPLOY_CMD =
  /\b(systemctl\s+(--\S+\s+)*(restart|start|reload|enable)|deploy(\.sh)?\b|kubectl\s+(apply|rollout|set)|helm\s+(install|upgrade)|docker\s+(push|compose\s+up|stack\s+deploy)|certbot|change-resource-record-sets|nginx\s+-s\s+reload|ansible-playbook)/i;

const BRIEF = [
  "Delivery task. pi-engineering checks completion against evidence, not your words:",
  "1. Write ACCEPTANCE.md first: one row per deliverable in the request, each with the command that proves it.",
  "2. Real dependencies only. Never write a stub/mock/stand-in into shipped code; fix the runtime or report the blocker.",
  "3. Web UI: call verify_web (routes = every page asked for, reference = the site to match) and look at the screenshots.",
  "4. Deploy through the existing path from a merged PR; then call verify_deploy and verify_stubs (host + deployed path).",
  "5. Finish with a table: criterion | result | evidence. Say NOT DONE if any row lacks evidence.",
].join("\n");

interface PiLike {
  on(event: string, handler: (event: never, ctx: never) => unknown): unknown;
  registerTool(tool: { name: string }): void;
  getAllTools?(): Array<{ name: string }>;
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
  const enforce = config.mode === "enforce";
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
    if (cls.delivery) await log({ event: "classified", reasons: cls.reasons, web: cls.web, deploy: cls.deploy });
    if (enforce && state.delivery.delivery)
      return { message: { customType: "pi-engineering:delivery-brief", content: BRIEF, display: false } };
    return undefined;
  }) as never);

  // Evidence is ordered by when a tool was CALLED: with parallel tool execution a
  // result can arrive after a later call's mutation, and must not count for it.
  const callSeq = new Map<string, number>();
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
    // A blocked write never happened; only an allowed one (audit mode) needs a later scan.
    if (!enforce) for (const f of findings) if (f.rule === "DG-STUB") state.recordStub(seq, f);
    if (findings.length > 0) {
      await log({
        event: enforce ? "blocked" : "would_block",
        tool,
        rules: findings.map((f) => f.rule),
        evidence: findings.map((f) => f.evidence),
      });
      if (enforce) {
        return {
          block: true,
          reason: findings.map((f) => `Blocked by the delivery gate (${f.rule}): ${f.reason}`).join("\n"),
        };
      }
    }
    // Record what this call changes, so later evidence must postdate it.
    if (tool === "write" || tool === "edit") {
      const path = String(input.path ?? input.file_path ?? "");
      state.recordMutation(seq, { web: WEB_FILE.test(path) });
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
        state.recordMutation(seq, { deploy, web: realWrites.some((w) => WEB_FILE.test(w)) });
    }
    return undefined;
  }) as never);

  pi.on("tool_result", ((event: {
    toolCallId?: string;
    toolName: string;
    input?: Record<string, unknown>;
    isError?: boolean;
  }) => {
    const seq = seqOf(event.toolCallId);
    if (event.toolName !== "bash") return undefined;
    const command = String(event.input?.command ?? "");
    if (isTestRun(command)) {
      state.recordCheck({ kind: "test", seq, ok: !event.isError, summary: command.slice(0, 120) });
    }
    return undefined;
  }) as never);

  pi.on("agent_before_settle", (async (
    event: { outcome?: string; entries?: unknown[]; context?: { llmMessages?: Msg[] } },
    ctx: UiCtx,
  ) => {
    // Aborted or failed runs belong to the recovery handlers, not the completion gate.
    if (event.outcome !== undefined && event.outcome !== "completed") return undefined;
    const text = lastAssistantText(event.context?.llmMessages);
    const v = evaluateSettle(state, text);
    if (v.pass) return undefined;
    const canPush = enforce && state.roundsThisTurn < config.maxRounds;
    await log({
      event: canPush ? "reprompt" : enforce ? "gave_up" : "would_reprompt",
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
    if (enforce) {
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

  registerToolsTolerant(pi, [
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
      async execute(_id, params) {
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
          seq: state.nextSeq(),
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
      async execute(_id, params) {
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
          seq: state.nextSeq(),
          ok: r.ok,
          summary: failed.length ? `failed: ${failed.join(", ")}` : "all checks passed",
          target: r.url,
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
      async execute(_id, params) {
        const r = await scanStubs({ path: String(params.path), host: params.host as string | undefined });
        state.recordCheck({
          kind: "stubs",
          seq: state.nextSeq(),
          ok: r.ok,
          summary: r.error ?? `${r.hits.length} hit(s) in ${r.where}`,
          target: r.where,
        });
        await log({ event: "check", kind: "stubs", ok: r.ok, where: r.where, hits: r.hits.length });
        return text(formatStubReport(r));
      },
    }),
  ] as never);
  return { state };
}
