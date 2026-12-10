/**
 * Tool-call loop guard (session review).
 *
 * The GenerationGuard watches streamed text only, so a model that calls the
 * same tool with the same arguments over and over is invisible to it — one
 * session ran the same append command 153 times. This guard sits on the
 * `tool_call` hook and:
 *
 *   - stops a tool call identical to the previous N consecutive calls
 *     (read-only status polling such as `gh pr checks` / `git status` gets a
 *     much higher cap, STATUS_POLL_LIMIT_FACTOR x N). The call cannot run, but
 *     the reason is guidance, never a bare "blocked": it says what happened,
 *     quotes the call's last result, and names the next step (a hint per tool
 *     family). After REFUSALS_BEFORE_ESCALATION refusals in a row it tells the
 *     model to stop calling the tool and write its final answer;
 *   - gives bash test/build commands a default timeout when none was set, so a
 *     hung suite cannot hold the session indefinitely. The hook can only set
 *     the bash tool's wall-clock `timeout` (it has no view of output
 *     activity), so the default is generous (1 h) for large builds;
 *   - declines to immediately re-run a bash command that just timed out, unless
 *     the caller deliberately raises its timeout (again with a next step). A user abort (Esc) is not a
 *     timeout and never blocks, and the refusal expires after a few other calls.
 *
 * Guidance comes earlier than refusal: from the 3rd identical call of ANY tool
 * (REPEAT_GUIDANCE_FROM) the call still runs, and the result gets a note
 * appended telling the model it is looping and what to do instead. Refusal
 * stays where it was, at the higher counts above. PI_UNSTUCK_GUIDANCE=0
 * turns the appended note off.
 *
 * Every knob is configurable via env (docs/usage.md, "Tool-call guard"):
 * PI_TOOL_CALL_GUARD=0 disables it, PI_REPEATED_TOOL_CALL_LIMIT sets N,
 * PI_BASH_TEST_TIMEOUT_SEC sets the default test/build timeout.
 */

export interface ToolCallGuardConfig {
  enabled: boolean;
  /** Identical consecutive calls allowed before the next one is blocked. */
  maxIdenticalConsecutive: number;
  /** Default timeout (seconds) applied to bash test/build commands with none set. */
  testCommandTimeoutSec: number;
}

export const DEFAULT_TOOL_CALL_GUARD_CONFIG: ToolCallGuardConfig = {
  enabled: true,
  maxIdenticalConsecutive: 8,
  testCommandTimeoutSec: 3600,
};

/** Read-only status polls may repeat this many times the identical-call limit. */
export const STATUS_POLL_LIMIT_FACTOR = 10;
/** A timed-out command stays blocked for this many other tool calls. */
export const INTERRUPTION_MEMORY_CALLS = 3;
/** After this many refusals of the same identical call, tell the model to stop and answer. */
export const REFUSALS_BEFORE_ESCALATION = 3;
/** From this identical call on (3rd), the result carries a guidance note; the call still runs. */
export const REPEAT_GUIDANCE_FROM = 3;
/** How much of the last result is quoted back to the model. */
const RESULT_EXCERPT_CHARS = 300;

function positiveInt(value: string | undefined, fallback: number): number {
  const n = value === undefined ? Number.NaN : Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function resolveToolCallGuardConfig(env: NodeJS.ProcessEnv = process.env): ToolCallGuardConfig {
  return {
    enabled: !/^(0|false|off|no)$/i.test(env.PI_TOOL_CALL_GUARD ?? ""),
    maxIdenticalConsecutive: positiveInt(
      env.PI_REPEATED_TOOL_CALL_LIMIT,
      DEFAULT_TOOL_CALL_GUARD_CONFIG.maxIdenticalConsecutive,
    ),
    testCommandTimeoutSec: positiveInt(
      env.PI_BASH_TEST_TIMEOUT_SEC,
      DEFAULT_TOOL_CALL_GUARD_CONFIG.testCommandTimeoutSec,
    ),
  };
}

/** Test, build, typecheck and lint invocations across common ecosystems, at command position. */
const TEST_OR_BUILD =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|typecheck|check|lint)\b|node\s+--test\b|npx\s+(?:tsc|vitest|jest|mocha|playwright)\b|tsc\b|vitest\b|jest\b|cargo\s+(?:test|build|check|clippy)\b|go\s+(?:test|build|vet)\b|pytest\b|python3?\s+-m\s+pytest\b|make\b|mvn\b|gradle\b|\.\/gradlew\b|sbt\b|dotnet\s+(?:test|build)\b)/;
/** Leading env assignments and transparent wrappers before the real command word. */
const COMMAND_PREFIX =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+|(?:time|sudo|nice|env|command|exec)\s+|timeout\s+(?:-\S+\s+)*\S+\s+)*/;

function runsTestOrBuild(command: string): boolean {
  return command
    .split(/&&|\|\||[;|&()\n]/)
    .some((segment) => TEST_OR_BUILD.test(segment.trim().replace(COMMAND_PREFIX, "")));
}

/**
 * A single read-only status query, optionally after a `sleep` and piped into
 * read-only filters: legitimate polling whose result does change over time.
 */
const STATUS_POLL =
  /^(?:sleep\s+\d+[smh]?\s*(?:&&|;)\s*)?(?:gh\s+(?:pr\s+(?:checks|status|view|list)|run\s+(?:list|view|watch)|issue\s+(?:view|list))|git\s+(?:status|log|diff|show|fetch|rev-parse|branch)|squeue|sacct|kubectl\s+get|docker\s+ps)\b[^;&|]*(?:\|\s*(?:head|tail|grep|jq|wc|sort)\b[^;&|]*)*$/;

const TIMED_OUT = /Command timed out after \d+ seconds/;

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function bashCommand(toolName: string, input: unknown): string | undefined {
  if (toolName !== "bash") return undefined;
  const command = (input as { command?: unknown } | undefined)?.command;
  return typeof command === "string" ? command.trim() : undefined;
}

export function unstuckGuidanceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|false|off|no)$/i.test(env.PI_UNSTUCK_GUIDANCE ?? "");
}

function nextStepHint(toolName: string): string {
  return toolName.startsWith("ledger_")
    ? "it is already recorded; record a different claim, or write your answer"
    : "change the arguments, use a different tool, or, if you have what you need, write your answer";
}

export interface ToolCallVerdict {
  block: true;
  reason: string;
}

export class ToolCallGuard {
  private readonly config: ToolCallGuardConfig;
  private lastSignature: string | undefined;
  private identicalRun = 0;
  /** Result text of the last call with `lastSignature`; refused calls never overwrite it. */
  private lastResult: string | undefined;
  private lastRefused = false;
  /** The bash command that last timed out, the timeout it had, and other calls seen since. */
  private interrupted: { command: string; timeout: number | undefined; otherCalls: number } | undefined;

  constructor(config: ToolCallGuardConfig = resolveToolCallGuardConfig()) {
    this.config = config;
  }

  /**
   * Inspect (and, for the default timeout, patch in place) a tool call before
   * it runs. Returns a block verdict, or undefined to let it run.
   */
  onToolCall(toolName: string, input: unknown): ToolCallVerdict | undefined {
    if (!this.config.enabled) return undefined;
    const signature = `${toolName}\u0000${stableStringify(input)}`;
    const repeated = signature === this.lastSignature;
    this.identicalRun = repeated ? this.identicalRun + 1 : 1;
    if (!repeated) this.lastResult = undefined;
    this.lastSignature = signature;
    this.lastRefused = false;
    const command = bashCommand(toolName, input);
    const limit =
      command !== undefined && STATUS_POLL.test(command)
        ? this.config.maxIdenticalConsecutive * STATUS_POLL_LIMIT_FACTOR
        : this.config.maxIdenticalConsecutive;
    if (this.identicalRun > limit) {
      this.lastRefused = true;
      const refusals = this.identicalRun - limit;
      if (refusals > REFUSALS_BEFORE_ESCALATION) {
        return {
          block: true,
          reason: `Stop calling ${toolName}. You have everything this call can give you. Write your final answer to the user now from the results you already have.`,
        };
      }
      const last = this.lastResult?.trim() ? this.lastResult.trim().slice(0, RESULT_EXCERPT_CHARS) : "not available";
      return {
        block: true,
        reason: `You already made this exact ${toolName} call ${this.identicalRun - 1} times; repeating it returns the same thing. Its last result was: ${last}. Next: use that result and do something different — ${nextStepHint(toolName)}.`,
      };
    }

    if (this.interrupted && this.interrupted.command !== command) {
      this.interrupted.otherCalls += 1;
      if (this.interrupted.otherCalls >= INTERRUPTION_MEMORY_CALLS) this.interrupted = undefined;
    }
    if (command === undefined) return undefined;
    const args = input as Record<string, unknown>;
    const timeout = typeof args.timeout === "number" ? args.timeout : undefined;
    const interrupted = this.interrupted;
    if (interrupted && interrupted.command === command) {
      const raised = timeout !== undefined && (interrupted.timeout === undefined || timeout > interrupted.timeout);
      if (!raised) {
        return {
          block: true,
          reason: `\`${command.slice(0, 120)}\` just timed out, and re-running it unchanged would do the same. Next: narrow it (e.g. a single test file), or re-run it with a larger explicit timeout.`,
        };
      }
      this.interrupted = undefined;
    }
    if (timeout === undefined && runsTestOrBuild(command)) args.timeout = this.config.testCommandTimeoutSec;
    return undefined;
  }

  /**
   * Record how a tool call ended. Returns guidance to append to the result
   * when this call is the 3rd or later identical one that still ran.
   */
  onToolResult(toolName: string, input: unknown, isError: boolean, text: string): string | undefined {
    if (!this.config.enabled) return undefined;
    let guidance: string | undefined;
    if (!this.lastRefused && `${toolName}\u0000${stableStringify(input)}` === this.lastSignature) {
      const previous = this.lastResult;
      this.lastResult = text;
      const command = bashCommand(toolName, input);
      const poll = command !== undefined && STATUS_POLL.test(command);
      // A status poll is expected to repeat; it only loops when its answer stops changing.
      if (this.identicalRun >= REPEAT_GUIDANCE_FROM && (!poll || previous === text) && unstuckGuidanceEnabled()) {
        const last = text.trim() ? text.trim().slice(0, RESULT_EXCERPT_CHARS) : "empty";
        guidance = `You already made this exact ${toolName} call ${this.identicalRun} times; repeating it returns the same thing. Its last result was: ${last}. Next: use that result and do something different — ${nextStepHint(toolName)}.`;
      }
    }
    const command = bashCommand(toolName, input);
    if (command === undefined) return guidance;
    // Only a timeout counts: "Command aborted" is the user pressing Esc, and
    // re-running after that is a deliberate choice, not a loop.
    if (isError && TIMED_OUT.test(text)) {
      const timeout = (input as { timeout?: unknown }).timeout;
      this.interrupted = { command, timeout: typeof timeout === "number" ? timeout : undefined, otherCalls: 0 };
    } else if (this.interrupted?.command === command) {
      this.interrupted = undefined;
    }
    return guidance;
  }
}

interface ToolHookHost {
  on(
    event: "tool_call",
    handler: (event: { toolName: string; input: unknown }) => Promise<ToolCallVerdict | undefined>,
  ): unknown;
  on(
    event: "tool_result",
    handler: (event: {
      toolName: string;
      input: unknown;
      isError: boolean;
      content?: unknown[];
    }) => Promise<{ content: unknown[] } | undefined>,
  ): unknown;
}

/** Attach one guard to a live session's tool_call / tool_result hooks. */
export function registerToolCallGuard(pi: ToolHookHost, guard: ToolCallGuard = new ToolCallGuard()): ToolCallGuard {
  pi.on("tool_call", async (event) => guard.onToolCall(String(event.toolName), event.input));
  pi.on("tool_result", async (event) => {
    const text = ((event.content ?? []) as { type?: string; text?: string }[])
      .map((part) => (part?.type === "text" ? (part.text ?? "") : ""))
      .join("\n");
    const note = guard.onToolResult(String(event.toolName), event.input, !!event.isError, text);
    return note ? { content: [...(event.content ?? []), { type: "text", text: `\n\n${note}` }] } : undefined;
  });
  return guard;
}
