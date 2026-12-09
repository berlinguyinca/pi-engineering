/**
 * Request composition: where the tokens of every model request go.
 *
 * Pure and observe-only. `composeRequest()` takes the message list Pi hands to
 * `context_with_system` (leading system message with prompt sections and tool
 * declarations, then user / assistant / toolResult messages) and counts
 * characters per category:
 *
 *   system:<section>   one per prompt section (preamble, rules, project_context, skills, ...)
 *   tool:<name>        one per tool declaration (JSON of name + description + parameters)
 *   user               user text
 *   assistant:text     assistant prose
 *   assistant:thinking assistant reasoning
 *   args:<tool>        tool-call arguments, per tool
 *   result:<tool>      tool results, per tool
 *   summary            compaction / branch summaries
 *   custom             extension messages
 *
 * Characters become tokens by calibration against the provider-reported prompt
 * size of the response to that same request (`input + cacheRead + cacheWrite`;
 * Pi's `input` already excludes cached tokens). Before a response exists the
 * numbers are 4-chars-per-token estimates and flagged as such.
 *
 * `CompositionLedger` accumulates a session: tokens re-sent per category over
 * all requests ("burn"), cache hits, and which declared tools were never called.
 * `rebuildLedger()` replays a session branch through the same code so a resumed
 * session shows its history.
 *
 * Nothing here is ever sent to the model, and nothing throws on odd input.
 */

export type CategoryCounts = Record<string, number>;

export const DEFAULT_CHARS_PER_TOKEN = 4;

export interface RequestComposition {
  /** Characters per category. */
  chars: CategoryCounts;
  totalChars: number;
  /** Names of the tool declarations carried by the request. */
  declaredTools: string[];
}

export interface CalibratedComposition {
  /** Tokens per category (fractional so the sum equals the reported size exactly). */
  tokens: CategoryCounts;
  totalTokens: number;
  /** True when no provider-reported prompt size was available. */
  estimated: boolean;
  charsPerToken: number;
}

export interface UsageLike {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
}

// ─── composeRequest ───────────────────────────────────────────────────────

const messageCache = new WeakMap<object, CategoryCounts>();

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

/** Characters of text in a message `content` (string or array of parts). */
function textLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const part of content) {
    if (typeof part === "string") n += part.length;
    else if (isRecord(part) && typeof part.text === "string") n += part.text.length;
  }
  return n;
}

function add(counts: CategoryCounts, key: string, n: number): void {
  if (n > 0) counts[key] = (counts[key] ?? 0) + n;
}

const COMPACTION_PREFIX = "The conversation history before this point was compacted";
const BRANCH_PREFIX = "The following is a summary of a branch that this conversation came back from";

function startsWithSummary(content: unknown): boolean {
  const first = typeof content === "string" ? content : Array.isArray(content) ? content[0] : undefined;
  const text = typeof first === "string" ? first : isRecord(first) && typeof first.text === "string" ? first.text : "";
  return text.startsWith(COMPACTION_PREFIX) || text.startsWith(BRANCH_PREFIX);
}

/** Per-message character counts (cached by object identity; never mutates the message). */
function messageChars(message: unknown): CategoryCounts {
  if (!isRecord(message)) return {};
  const cached = messageCache.get(message);
  if (cached) return cached;
  const counts: CategoryCounts = {};
  try {
    switch (message.role) {
      case "user":
        add(counts, startsWithSummary(message.content) ? "summary" : "user", textLength(message.content));
        break;
      case "assistant": {
        const parts = Array.isArray(message.content) ? message.content : [];
        if (typeof message.content === "string") add(counts, "assistant:text", message.content.length);
        for (const part of parts) {
          if (!isRecord(part)) continue;
          if (part.type === "text") add(counts, "assistant:text", textLength([part]));
          else if (part.type === "thinking") {
            add(counts, "assistant:thinking", typeof part.thinking === "string" ? part.thinking.length : 0);
          } else if (part.type === "toolCall") {
            const name = typeof part.name === "string" && part.name ? part.name : "unknown";
            add(counts, `args:${name}`, name.length + jsonLength(part.arguments));
          }
        }
        break;
      }
      case "toolResult": {
        const name = typeof message.toolName === "string" && message.toolName ? message.toolName : "unknown";
        add(counts, `result:${name}`, textLength(message.content));
        break;
      }
      case "bashExecution":
        add(
          counts,
          "result:bash",
          (typeof message.command === "string" ? message.command.length : 0) +
            (typeof message.output === "string" ? message.output.length : 0),
        );
        break;
      case "compactionSummary":
      case "branchSummary":
        add(counts, "summary", typeof message.summary === "string" ? message.summary.length : 0);
        break;
      case "custom":
        add(counts, "custom", textLength(message.content));
        break;
      default:
        break;
    }
  } catch {
    // A malformed message contributes nothing rather than breaking the footer.
  }
  messageCache.set(message, counts);
  return counts;
}

/** Replay system messages in order: sections patch by name (`null` removes), tools by name. */
function replaySystem(messages: readonly unknown[]): { sections: Map<string, number>; tools: Map<string, number> } {
  const sections = new Map<string, number>();
  const tools = new Map<string, number>();
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "system") continue;
    try {
      const body = textLength(message.content);
      if (body > 0) sections.set("prompt", body);
      if (isRecord(message.sections)) {
        for (const [name, value] of Object.entries(message.sections)) {
          if (typeof value === "string") sections.set(name, value.length);
          else if (value === null) sections.delete(name);
        }
      }
      if (Array.isArray(message.toolsAdded)) {
        for (const tool of message.toolsAdded) {
          if (!isRecord(tool) || typeof tool.name !== "string") continue;
          tools.set(
            tool.name,
            jsonLength({ name: tool.name, description: tool.description, parameters: tool.parameters }),
          );
        }
      }
      if (Array.isArray(message.toolsRemoved)) {
        for (const tool of message.toolsRemoved) {
          if (isRecord(tool) && typeof tool.name === "string") tools.delete(tool.name);
        }
      }
    } catch {
      // skip a malformed system message
    }
  }
  return { sections, tools };
}

export function composeRequest(messages: unknown): RequestComposition {
  const chars: CategoryCounts = {};
  const list: readonly unknown[] = Array.isArray(messages) ? messages : [];
  const { sections, tools } = replaySystem(list);
  for (const [name, n] of sections) add(chars, `system:${name}`, n);
  for (const [name, n] of tools) add(chars, `tool:${name}`, n);
  for (const message of list) {
    for (const [key, n] of Object.entries(messageChars(message))) add(chars, key, n);
  }
  let totalChars = 0;
  for (const n of Object.values(chars)) totalChars += n;
  return { chars, totalChars, declaredTools: [...tools.keys()] };
}

// ─── calibration ──────────────────────────────────────────────────────────

/** Provider-reported prompt size: Pi's `input` excludes cache reads and writes. */
export function promptTokensOf(usage: UsageLike | undefined): number {
  if (!usage) return 0;
  return num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite);
}

/** cacheRead / (input + cacheRead + cacheWrite), or undefined without a prompt. */
export function cacheHitRate(usage: UsageLike | undefined): number | undefined {
  const prompt = promptTokensOf(usage);
  return prompt > 0 ? num(usage?.cacheRead) / prompt : undefined;
}

export function calibrate(
  composition: RequestComposition,
  reportedPromptTokens?: number,
  fallbackCharsPerToken = DEFAULT_CHARS_PER_TOKEN,
): CalibratedComposition {
  const reported = num(reportedPromptTokens);
  const calibrated = reported > 0 && composition.totalChars > 0;
  const charsPerToken = calibrated ? composition.totalChars / reported : fallbackCharsPerToken;
  const tokens: CategoryCounts = {};
  let totalTokens = 0;
  for (const [key, n] of Object.entries(composition.chars)) {
    const t = n / charsPerToken;
    tokens[key] = t;
    totalTokens += t;
  }
  return { tokens, totalTokens, estimated: !calibrated, charsPerToken };
}

// ─── ledger ───────────────────────────────────────────────────────────────

export interface LedgerSnapshot {
  /** Calibrated requests seen this session. */
  requests: number;
  /** Composition of the latest request (estimate until its response arrives). */
  current?: CalibratedComposition;
  /** Tokens re-sent per category, summed over all calibrated requests. */
  burn: CategoryCounts;
  burnTotal: number;
  cache: {
    /** Hit rate of the last response, 0..1. */
    last?: number;
    /** Token-weighted hit rate over the session, 0..1. */
    session?: number;
    cacheReadTokens: number;
    promptTokens: number;
  };
  tools: {
    /** Per-request token cost of each declared tool (latest request). */
    declared: CategoryCounts;
    called: string[];
    unused: Array<{ name: string; tokensPerRequest: number }>;
    unusedTokensPerRequest: number;
  };
}

export class CompositionLedger {
  private pending: RequestComposition | undefined;
  private lastCalibrated: CalibratedComposition | undefined;
  private lastComposition: RequestComposition | undefined;
  private requests = 0;
  private burn: CategoryCounts = {};
  private cacheReadTokens = 0;
  private promptTokens = 0;
  private lastRate: number | undefined;
  private declared: CategoryCounts = {};
  private readonly called = new Set<string>();

  /** Observe the request about to be sent. Never mutates `messages`. */
  observeRequest(messages: unknown): void {
    try {
      this.pending = composeRequest(messages);
    } catch {
      this.pending = undefined;
    }
  }

  /** Record the tool names the assistant called (also used when replaying history). */
  noteAssistant(message: unknown): void {
    if (!isRecord(message) || !Array.isArray(message.content)) return;
    for (const part of message.content) {
      if (isRecord(part) && part.type === "toolCall" && typeof part.name === "string") this.called.add(part.name);
    }
  }

  /** Observe the response to the pending request: calibrate and accumulate. */
  observeResponse(usage: UsageLike | undefined, assistantMessage?: unknown): void {
    try {
      this.noteAssistant(assistantMessage);
      const prompt = promptTokensOf(usage);
      const composition = this.pending;
      this.pending = undefined;
      if (!composition || prompt <= 0) return;
      const calibrated = calibrate(composition, prompt);
      this.requests += 1;
      this.lastCalibrated = calibrated;
      this.lastComposition = composition;
      for (const [key, t] of Object.entries(calibrated.tokens)) this.burn[key] = (this.burn[key] ?? 0) + t;
      this.promptTokens += prompt;
      this.cacheReadTokens += num(usage?.cacheRead);
      this.lastRate = cacheHitRate(usage);
      this.declared = {};
      for (const name of composition.declaredTools) {
        const t = calibrated.tokens[`tool:${name}`];
        if (t !== undefined) this.declared[name] = t;
      }
    } catch {
      // observation must never break a turn
    }
  }

  snapshot(): LedgerSnapshot {
    const current = this.pending ? calibrate(this.pending, undefined) : this.lastCalibrated;
    let burnTotal = 0;
    for (const t of Object.values(this.burn)) burnTotal += t;
    const unused = Object.entries(this.declared)
      .filter(([name]) => !this.called.has(name))
      .map(([name, tokensPerRequest]) => ({ name, tokensPerRequest }))
      .sort((a, b) => b.tokensPerRequest - a.tokensPerRequest);
    return {
      requests: this.requests,
      current,
      burn: { ...this.burn },
      burnTotal,
      cache: {
        last: this.lastRate,
        session: this.promptTokens > 0 ? this.cacheReadTokens / this.promptTokens : undefined,
        cacheReadTokens: this.cacheReadTokens,
        promptTokens: this.promptTokens,
      },
      tools: {
        declared: { ...this.declared },
        called: [...this.called].sort(),
        unused,
        unusedTokensPerRequest: unused.reduce((s, u) => s + u.tokensPerRequest, 0),
      },
    };
  }
}

/**
 * Rebuild a ledger from a session branch (`sessionManager.getBranch()`), so a
 * resumed session shows its history. Replays message, compaction,
 * branch_summary and custom_message entries through the same observe path.
 */
export function rebuildLedger(
  entries: unknown,
  ledger: CompositionLedger = new CompositionLedger(),
): CompositionLedger {
  if (!Array.isArray(entries)) return ledger;
  let context: Array<{ id?: string; message: unknown }> = [];
  for (const entry of entries) {
    try {
      if (!isRecord(entry)) continue;
      const id = typeof entry.id === "string" ? entry.id : undefined;
      if (entry.type === "message" && isRecord(entry.message)) {
        const message = entry.message;
        if (message.role === "assistant" && isRecord(message.usage)) {
          ledger.observeRequest(context.map((c) => c.message));
          ledger.observeResponse(message.usage as UsageLike, message);
        } else if (message.role === "assistant") {
          ledger.noteAssistant(message);
        }
        context.push({ id, message });
      } else if (entry.type === "compaction") {
        const keptFrom = context.findIndex((c) => c.id !== undefined && c.id === entry.firstKeptEntryId);
        const kept = keptFrom >= 0 ? context.slice(keptFrom) : [];
        const systems = isRecord(entry.systemMessage)
          ? [{ message: entry.systemMessage }]
          : context.filter((c) => isRecord(c.message) && c.message.role === "system");
        context = [
          ...systems,
          { id, message: { role: "compactionSummary", summary: entry.summary } },
          ...kept.filter((c) => !(isRecord(c.message) && c.message.role === "system")),
        ];
      } else if (entry.type === "branch_summary") {
        context.push({ id, message: { role: "branchSummary", summary: entry.summary } });
      } else if (entry.type === "custom_message") {
        context.push({ id, message: { role: "custom", content: entry.content } });
      }
    } catch {
      // skip a malformed entry
    }
  }
  return ledger;
}

// ─── labels, grouping, footer status ──────────────────────────────────────

const SECTION_LABELS: Record<string, string> = {
  project_context: "AGENTS.md",
  skills: "skills",
  mcp_servers: "mcp list",
  tools: "tools",
  preamble: "preamble",
  rules: "rules",
  docs: "docs",
  cwd: "cwd",
  prompt: "system prompt",
};

/** Short human label of one category. */
export function categoryLabel(category: string): string {
  const i = category.indexOf(":");
  const kind = i < 0 ? category : category.slice(0, i);
  const name = i < 0 ? "" : category.slice(i + 1);
  switch (kind) {
    case "system":
      return SECTION_LABELS[name] ?? name;
    case "tool":
      return `tool ${name}`;
    case "args":
      return `${name} args`;
    case "result":
      return `${name} out`;
    case "assistant":
      return name === "thinking" ? "thinking" : "replies";
    case "user":
      return "user";
    case "summary":
      return "summary";
    case "custom":
      return "custom";
    default:
      return category;
  }
}

/** The footer groups every tool declaration (and the prose tool list) as "tools". */
function footerGroup(category: string): string {
  if (category.startsWith("tool:") || category === "system:tools") return "tools";
  return categoryLabel(category);
}

export interface ConsumerShare {
  label: string;
  tokens: number;
  /** 0..100 of the request's prompt tokens. */
  pct: number;
}

/** Biggest consumers by footer group, largest first. */
export function topConsumers(composition: CalibratedComposition | undefined, limit = 3): ConsumerShare[] {
  if (!composition || composition.totalTokens <= 0) return [];
  const groups = new Map<string, number>();
  for (const [category, tokens] of Object.entries(composition.tokens)) {
    const group = footerGroup(category);
    groups.set(group, (groups.get(group) ?? 0) + tokens);
  }
  return [...groups.entries()]
    .map(([label, tokens]) => ({ label, tokens, pct: (tokens / composition.totalTokens) * 100 }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, limit);
}

/** Precomputed meter data the footer renders. Computed once per request, not per render. */
export interface ContextMeterStatus {
  /** Responses observed (0 means no cache figure yet). */
  requests: number;
  /** 0..100, last response. */
  cacheLastPct?: number;
  /** 0..100, session. */
  cacheSessionPct?: number;
  top: Array<{ label: string; pct: number }>;
  /** True while the breakdown is a chars/4 estimate. */
  estimated: boolean;
}

export function toMeterStatus(snapshot: LedgerSnapshot): ContextMeterStatus {
  return {
    requests: snapshot.requests,
    cacheLastPct: snapshot.cache.last === undefined ? undefined : snapshot.cache.last * 100,
    cacheSessionPct: snapshot.cache.session === undefined ? undefined : snapshot.cache.session * 100,
    top: topConsumers(snapshot.current, 3).map((c) => ({ label: c.label, pct: c.pct })),
    estimated: snapshot.current?.estimated ?? true,
  };
}
