/**
 * Herdr handoff instead of in-place compaction.
 *
 * A pi session running in a herdr pane never compacts its own context. The
 * herdr handoff controller moves it to a successor in a fresh pane before the
 * context fills; the successor may ask the original session follow-up
 * questions (`ask`), and the original pane is closed only after the successor
 * releases it. This module holds the pure policy (detection, the handoff
 * point, the answer-only guidance) and the two extension seams (the ask bridge
 * and the guidance hook). The control-socket ops live in SessionControl.ts.
 */

import { commandFromToolInput, isMutatingTool } from "../lifecycle/destructive.ts";

export const HANDOFF_AT_WINDOW_FRACTION = 0.7;
export const HANDOFF_HEADROOM_TOKENS = 8192;
export const ASK_PREFIX =
  "[Question from your successor session, which has taken over your work. Answer from what you already know and your transcript; do not start, continue or change any work.]\n\n";
export const ASK_MAX_TEXT_BYTES = 8192;
export const ASK_DEFAULT_TIMEOUT_MS = 600_000;
export const ASK_MAX_TIMEOUT_MS = 1_800_000;

/** True in a herdr pane unless `PI_HERDR_HANDOFF=0|false|off|no`. */
export function isInHerdrPane(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.HERDR_PANE_ID) && !/^(0|false|off|no)$/i.test(env.PI_HERDR_HANDOFF ?? "");
}

/** Token count at which the handoff controller should move the session. */
export function handoffAtTokens(window: number, reserveTokens: number): number {
  return Math.max(
    0,
    Math.min(Math.round(window * HANDOFF_AT_WINDOW_FRACTION), window - reserveTokens - HANDOFF_HEADROOM_TOKENS),
  );
}

export interface ContextStatus {
  tokens: number | null;
  window: number | null;
  handoffAtTokens: number | null;
  handoffDue: boolean;
  inHerdrPane: boolean;
  compactionSuppressed: boolean;
}

export function contextStatus(input: {
  tokens: number | null | undefined;
  window: number | null | undefined;
  reserveTokens: number | null | undefined;
  inHerdrPane: boolean;
}): ContextStatus {
  const window = input.window && input.window > 0 ? input.window : null;
  const tokens = typeof input.tokens === "number" ? input.tokens : null;
  const at =
    window !== null && typeof input.reserveTokens === "number" ? handoffAtTokens(window, input.reserveTokens) : null;
  return {
    tokens,
    window,
    handoffAtTokens: at,
    handoffDue: tokens !== null && at !== null && tokens >= at,
    inHerdrPane: input.inHerdrPane,
    compactionSuppressed: input.inHerdrPane,
  };
}

export interface HandoffSuccessor {
  paneId?: string;
  sessionId?: string;
  handoffId?: string;
}
export interface HandoffState {
  state: "handed_off" | "active";
  successor: HandoffSuccessor | null;
  since: string | null;
}
export const ACTIVE_HANDOFF: HandoffState = { state: "active", successor: null, since: null };

export function describeSuccessor(successor: HandoffSuccessor | null | undefined): string {
  const s = successor ?? {};
  return s.paneId ?? s.sessionId ?? s.handoffId ?? "its successor session";
}

export function handoffGuidance(successor: HandoffSuccessor | null | undefined): string {
  return `This session has handed off to ${describeSuccessor(successor)}. Answer questions only; the successor owns the work now.`;
}

const READ_ONLY_COMMANDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "wc",
  "pwd",
  "echo",
  "printf",
  "stat",
  "file",
  "du",
  "df",
  "which",
  "whoami",
  "date",
  "printenv",
  "tree",
  "sort",
  "uniq",
  "cut",
  "basename",
  "dirname",
  "realpath",
  "diff",
  "cmp",
  "true",
  "sleep",
  "jq",
  "id",
  "uname",
  "hostname",
  "test",
  "[",
]);
const READ_ONLY_GIT = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "blame",
  "describe",
  "remote",
  "tag",
  "config",
]);

/** Conservative: only plainly read-only shell commands count; everything else is mutating. */
export function isReadOnlyBash(command: string): boolean {
  if (/[>`&]|\$\(|<\(|\bsudo\b/.test(command.replace(/2>&1|&&/g, " "))) return false;
  const segments = command
    .split(/\|\||&&|;|\||\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!segments.length) return false;
  return segments.every((segment) => {
    const words = segment.split(/\s+/);
    const name = words[0]!.replace(/^.*\//, "");
    if (name === "git") {
      const sub = words.slice(1).find((w) => !w.startsWith("-"));
      if (!sub || !READ_ONLY_GIT.has(sub)) return false;
      return !/\s(--set|--unset|--add|-d|-D|-m|-M|--delete)\b/.test(segment);
    }
    if (name === "find") return !/\s-(exec|execdir|delete|ok|fprint|fls)\b/.test(segment);
    if (name === "sort") return !/\s-o\b/.test(segment);
    return READ_ONLY_COMMANDS.has(name);
  });
}

/** Does this tool call change state (so the handed-off session should be reminded it only answers)? */
export function isMutatingCall(toolName: string, input: unknown): boolean {
  if (!isMutatingTool(toolName)) return false;
  if (toolName === "bash" || toolName === "powershell") {
    const command = commandFromToolInput(input);
    return !(command && toolName === "bash" && isReadOnlyBash(command));
  }
  return true;
}

// ─── Extension seams ───────────────────────────────────────────────────────

export interface HandoffHost {
  on(event: string, handler: (event: never, ctx: never) => unknown): void;
}
export interface AskHost extends HandoffHost {
  sendUserMessage(content: string, options?: { deliverAs?: "steer" | "followUp" }): unknown;
}

interface ToolResultLike {
  toolName: string;
  input?: unknown;
  content: Array<{ type: string; text?: string }>;
}

/**
 * While handed off, append the answer-only guidance to the result of every
 * mutating tool call. Guidance only: the call is never blocked.
 */
export function registerHandoffGuidance(pi: HandoffHost, getState: () => HandoffState | undefined): void {
  pi.on("tool_result", ((event: ToolResultLike) => {
    const state = getState();
    if (state?.state !== "handed_off" || !isMutatingCall(event.toolName, event.input)) return undefined;
    return {
      content: [...event.content, { type: "text", text: `\n\n[handoff] ${handoffGuidance(state.successor)}` }],
    };
  }) as never);
}

function assistantText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: string; content?: unknown } | undefined;
    if (message?.role !== "assistant") continue;
    const content = message.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part: { type?: string; text?: string }) => (part?.type === "text" ? (part.text ?? "") : ""))
              .join("")
          : "";
    if (text.trim()) return text.trim();
  }
  return "";
}

export interface AskBridge {
  /** Inject `text` as a user turn and resolve with that turn's final assistant text. Rejects Error("timeout"). */
  ask(text: string, timeoutMs: number): Promise<string>;
}

/**
 * The session side of the `ask` op: sends the question as a user turn and
 * waits for the `agent_end` of the run it started. `onTimeout` lets the host
 * abort the stuck turn so the session is free again.
 */
export function createAskBridge(pi: AskHost, options: { onTimeout?: () => void } = {}): AskBridge {
  let pending: { resolve(text: string): void } | null = null;
  pi.on("agent_end", ((event: { messages?: unknown[] }) => {
    const current = pending;
    if (!current) return;
    pending = null;
    current.resolve(assistantText(event.messages ?? []));
  }) as never);
  return {
    ask(text, timeoutMs) {
      if (pending) return Promise.reject(new Error("busy"));
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = null;
          options.onTimeout?.();
          reject(new Error("timeout"));
        }, timeoutMs);
        pending = {
          resolve: (answer) => {
            clearTimeout(timer);
            resolve(answer);
          },
        };
        try {
          Promise.resolve(pi.sendUserMessage(ASK_PREFIX + text)).catch((error) => {
            clearTimeout(timer);
            pending = null;
            reject(error instanceof Error ? error : new Error(String(error)));
          });
        } catch (error) {
          clearTimeout(timer);
          pending = null;
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
  };
}
