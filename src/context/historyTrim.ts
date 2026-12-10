/**
 * History trimming: elide OLD bulky content from the messages pi re-sends on every request.
 *
 * Pure and deterministic: the same messages and config always give the same output, and the
 * input is never mutated (changed messages are copy-on-write clones; untouched messages are
 * shared by reference). Nothing here touches the session file; pi hands the `context`
 * handler a deep copy and the model sees only what the handler returns.
 *
 * Caching design. Provider prefix caches need the request prefix to be byte-identical from
 * one request to the next. Eliding "everything older than the last N" would move the
 * boundary on every turn and rewrite bytes in the middle of the prompt each time. Instead
 * the boundary is quantised on the *savings* it buys:
 *
 *   S(i) = chars saved by eliding every elidable item in messages[0, i)
 *   k    = floor(S(p) / stepChars)          p = start of the keep window
 *   B    = smallest i with S(i) >= k * step  (0 when k = 0)
 *
 * Messages [0, B) are elided, [B, end) are untouched. S(i) depends only on messages before
 * i, which never change while the conversation grows, so B is constant until S(p) crosses
 * the next multiple of `stepChars`; only then does it jump, eliding the whole accumulated
 * region at once. Between jumps the transformed prefix is byte-identical request to request.
 * It is stateless, so it also survives a process restart.
 */

import type { HistoryTrimConfig } from "./historyTrimConfig.ts";

/** Loose message shape: handlers can receive anything, so every access is checked. */
type Rec = Record<string, unknown>;

const TAG = "elided by pi-engineering";

/** Argument string fields that hold bulk, by tool. `edits[]` items are handled for `edit`. */
const BULKY_ARGS: Record<string, { fields: string[]; nested?: string }> = {
  write: { fields: ["content"] },
  edit: { fields: ["oldText", "newText"], nested: "edits" },
  codemode: { fields: ["code"] },
};

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const fmt = (n: number) => n.toLocaleString("en-US");

/** `s.slice(0, n)` without splitting a surrogate pair. */
function safeHead(s: string, n: number): string {
  if (n >= s.length) return s;
  const c = s.charCodeAt(n - 1);
  return s.slice(0, n > 0 && c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

/** The last `n` chars of `s` without splitting a surrogate pair. */
function safeTail(s: string, n: number): string {
  if (n <= 0) return "";
  if (n >= s.length) return s;
  const c = s.charCodeAt(s.length - n);
  return s.slice(c >= 0xdc00 && c <= 0xdfff ? s.length - n + 1 : s.length - n);
}

/** Head/tail elision of one text; undefined when it is short enough to keep whole. */
export function elideText(text: string, head: number, tail: number, minChars: number): string | undefined {
  if (text.length <= minChars) return undefined;
  const h = safeHead(text, head);
  const t = safeTail(text, tail);
  const elided = text.length - h.length - t.length;
  const marker = `\n[... ${TAG}: ${fmt(elided)} chars ...]\n`;
  if (elided <= marker.length) return undefined; // not worth it
  return h + marker + t;
}

function describeArg(tool: string, field: string, chars: number, path: string | undefined): string {
  const where = path ? ` ${tool === "write" ? "to" : "in"} ${path}` : "";
  if (tool === "write") return `[${TAG}: ${fmt(chars)} chars written${where} — read the file if you need it]`;
  if (tool === "edit")
    return `[${TAG}: ${fmt(chars)} chars of ${field} edited${where} — read the file for its current content]`;
  if (tool === "codemode")
    return `[${TAG}: ${fmt(chars)} chars of ${field} executed — re-run or re-write it if you need it]`;
  return `[${TAG}: ${fmt(chars)} chars of ${field} — elided]`;
}

/** Replace the bulky string fields of one flat record; undefined when none is over the limit. */
function elideFields(tool: string, fields: string[], args: Rec, minArg: number, path: string | undefined) {
  let out: Rec | undefined;
  for (const field of fields) {
    const v = args[field];
    if (typeof v === "string" && v.length > minArg) {
      out ??= { ...args };
      out[field] = describeArg(tool, field, v.length, path);
    }
  }
  return out;
}

function elideArgObject(tool: string, args: Rec, minArg: number, path: string | undefined): Rec | undefined {
  const spec = BULKY_ARGS[tool];
  if (!spec) return undefined;
  let out = elideFields(tool, spec.fields, args, minArg, path);
  const nested = spec.nested ? args[spec.nested] : undefined;
  if (spec.nested && Array.isArray(nested)) {
    let items: unknown[] | undefined;
    nested.forEach((item, idx) => {
      const changed = isRec(item) ? elideFields(tool, spec.fields, item, minArg, path) : undefined;
      if (!changed) return;
      items ??= nested.slice();
      items[idx] = changed;
    });
    if (items) {
      out ??= { ...args };
      out[spec.nested] = items;
    }
  }
  return out;
}

/** Elide one message; returns the same object when nothing applies. Never throws. */
export function elideMessage(message: unknown, config: HistoryTrimConfig): unknown {
  try {
    if (!isRec(message) || !Array.isArray(message.content)) return message;
    if (message.role === "assistant") {
      let blocks: unknown[] | undefined;
      message.content.forEach((block, idx) => {
        if (!isRec(block) || block.type !== "toolCall" || typeof block.name !== "string" || !isRec(block.arguments))
          return;
        const path = [block.arguments.path, block.arguments.file_path].find((p) => typeof p === "string") as
          | string
          | undefined;
        const args = elideArgObject(block.name, block.arguments, config.minArgChars, path);
        if (!args) return;
        blocks ??= (message.content as unknown[]).slice();
        blocks[idx] = { ...block, arguments: args };
      });
      return blocks ? { ...message, content: blocks } : message;
    }
    if (message.role === "toolResult") {
      // An error keeps twice the head: its first lines say what went wrong.
      const head = message.isError === true ? config.headChars * 2 : config.headChars;
      let blocks: unknown[] | undefined;
      message.content.forEach((block, idx) => {
        if (!isRec(block) || block.type !== "text" || typeof block.text !== "string") return;
        const text = elideText(block.text, head, config.tailChars, config.minResultChars);
        if (text === undefined) return;
        blocks ??= (message.content as unknown[]).slice();
        blocks[idx] = { ...block, text };
      });
      return blocks ? { ...message, content: blocks } : message;
    }
    return message;
  } catch {
    return message;
  }
}

/** Chars of the parts of a message that elision can shrink. */
function weight(message: unknown): number {
  try {
    if (!isRec(message) || !Array.isArray(message.content)) return 0;
    let n = 0;
    for (const b of message.content) {
      if (!isRec(b)) continue;
      if (b.type === "text" && typeof b.text === "string") n += b.text.length;
      else if (b.type === "toolCall" && isRec(b.arguments)) n += JSON.stringify(b.arguments).length;
    }
    return n;
  } catch {
    return 0;
  }
}

/** Index where the keep window starts: everything from here on is never touched. */
export function keepWindowStart(messages: readonly unknown[], config: HistoryTrimConfig): number {
  const role = (i: number) => (isRec(messages[i]) ? messages[i].role : undefined);
  let start = 0;
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (role(i) !== "toolResult") continue;
    if (++seen === config.keepToolResults) {
      start = i;
      break;
    }
  }
  if (seen < config.keepToolResults) return 0;
  // Keep the issuing assistant message (and sibling results) together with its results.
  while (start > 0 && role(start - 1) === "toolResult") start--;
  if (start > 0 && role(start - 1) === "assistant") start--;
  if (config.keepUserTurns > 0) {
    let users = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (role(i) === "user" && ++users === config.keepUserTurns) {
        start = Math.min(start, i);
        break;
      }
    }
    if (users < config.keepUserTurns) return 0;
  }
  return start;
}

export interface HistoryTrimResult {
  /** The messages to send; the input array itself when nothing was elided. */
  messages: unknown[];
  /** Index of the first message left whole (0 = nothing elided). */
  boundary: number;
  /** Chars removed. */
  savedChars: number;
}

/** Apply history trimming. Never throws and never mutates `messages`. */
export function trimHistory(messages: readonly unknown[], config: HistoryTrimConfig): HistoryTrimResult {
  const untouched: HistoryTrimResult = { messages: messages as unknown[], boundary: 0, savedChars: 0 };
  try {
    if (!config.enabled || !Array.isArray(messages)) return untouched;
    const windowStart = keepWindowStart(messages, config);
    if (windowStart <= 0) return untouched;
    // Per-message elision and its savings, for messages older than the keep window.
    const elided: unknown[] = new Array(windowStart);
    const saved: number[] = new Array(windowStart);
    let total = 0;
    for (let i = 0; i < windowStart; i++) {
      const next = elideMessage(messages[i], config);
      elided[i] = next;
      saved[i] = next === messages[i] ? 0 : Math.max(0, weight(messages[i]) - weight(next));
      total += saved[i] as number;
    }
    const steps = Math.floor(total / config.stepChars);
    if (steps === 0) return untouched;
    // Smallest boundary whose cumulative savings reach the quantised target.
    const target = steps * config.stepChars;
    let boundary = 0;
    let cumulative = 0;
    while (boundary < windowStart && cumulative < target) cumulative += saved[boundary++] as number;
    const out = messages.slice();
    let savedChars = 0;
    for (let i = 0; i < boundary; i++) {
      out[i] = elided[i];
      savedChars += saved[i] as number;
    }
    return savedChars === 0 ? untouched : { messages: out, boundary, savedChars };
  } catch {
    return untouched;
  }
}
