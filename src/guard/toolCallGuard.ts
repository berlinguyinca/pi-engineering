/**
 * Tool-call loop guard (session review).
 *
 * The GenerationGuard watches streamed text only, so a model that calls the
 * same tool with the same arguments over and over is invisible to it — one
 * session ran the same append command 153 times. This guard sits on the
 * `tool_call` hook and:
 *
 *   - blocks a tool call identical to the previous N consecutive calls
 *     (read-only status polling such as `gh pr checks` / `git status` gets a
 *     much higher cap, STATUS_POLL_LIMIT_FACTOR x N); when the model keeps
 *     regenerating the same blocked call anyway, after
 *     terminateAfterRepeatedBlocks consecutive blocks the verdict also sets
 *     `terminate`, which stops the agent loop instead of feeding it another
 *     turn (a session regenerated one blocked call ~600 times);
 *   - gives bash test/build commands a default timeout when none was set, so a
 *     hung suite cannot hold the session indefinitely. The hook can only set
 *     the bash tool's wall-clock `timeout` (it has no view of output
 *     activity), so the default is generous (1 h) for large builds;
 *   - refuses to immediately re-run a bash command that just timed out, unless
 *     the caller deliberately raises its timeout. A user abort (Esc) is not a
 *     timeout and never blocks, and the refusal expires after a few other calls.
 *
 * Every knob is configurable via env (docs/usage.md, "Tool-call guard"):
 * PI_TOOL_CALL_GUARD=0 disables it, PI_REPEATED_TOOL_CALL_LIMIT sets N,
 * PI_BASH_TEST_TIMEOUT_SEC sets the default test/build timeout, and
 * PI_TOOL_CALL_TERMINATE_AFTER_REPEATED_BLOCKS sets the escalation threshold
 * (0 disables termination).
 */

export interface ToolCallGuardConfig {
  enabled: boolean;
  /** Identical consecutive calls allowed before the next one is blocked. */
  maxIdenticalConsecutive: number;
  /** Default timeout (seconds) applied to bash test/build commands with none set. */
  testCommandTimeoutSec: number;
  /**
   * Consecutive blocks of the same identical call after which the block also
   * terminates the agent. 0 disables termination (block-only, the historical
   * behaviour).
   */
  terminateAfterRepeatedBlocks: number;
  /**
   * After this many consecutive identical calls whose results are also
   * byte-identical, the next call is blocked even below the count limit:
   * identical output proves the call cannot change anything. 0 disables this
   * early block (the count limit alone decides). Status polling is exempt.
   */
  identicalResultBlockAfter: number;
}

export const DEFAULT_TOOL_CALL_GUARD_CONFIG: ToolCallGuardConfig = {
  enabled: true,
  maxIdenticalConsecutive: 8,
  testCommandTimeoutSec: 3600,
  terminateAfterRepeatedBlocks: 3,
  identicalResultBlockAfter: 3,
};

/** Read-only status polls may repeat this many times the identical-call limit. */
export const STATUS_POLL_LIMIT_FACTOR = 10;
/** A timed-out command stays blocked for this many other tool calls. */
export const INTERRUPTION_MEMORY_CALLS = 3;

function positiveInt(value: string | undefined, fallback: number): number {
  const n = value === undefined ? Number.NaN : Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Non-negative ints for knobs where 0 is a meaningful setting (disable). */
function nonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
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
    terminateAfterRepeatedBlocks: nonNegativeInt(
      env.PI_TOOL_CALL_TERMINATE_AFTER_REPEATED_BLOCKS,
      DEFAULT_TOOL_CALL_GUARD_CONFIG.terminateAfterRepeatedBlocks,
    ),
    identicalResultBlockAfter: nonNegativeInt(
      env.PI_TOOL_CALL_IDENTICAL_RESULT_BLOCK,
      DEFAULT_TOOL_CALL_GUARD_CONFIG.identicalResultBlockAfter,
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

export interface ToolCallVerdict {
  block: true;
  reason: string;
  /**
   * Set when the block should also stop the agent loop: the model has kept
   * regenerating the same blocked call and another turn would only repeat it.
   */
  terminate?: boolean;
}

export class ToolCallGuard {
  private readonly config: ToolCallGuardConfig;
  private lastSignature: string | undefined;
  private identicalRun = 0;
  /** Consecutive blocks of the current identical-call signature, for termination escalation. */
  private consecutiveBlocks = 0;
  /** The result the last call returned, so a block can quote it back instead of only refusing. */
  private lastResult: { signature: string; text: string } | undefined;
  /**
   * Consecutive identical calls whose results were also byte-identical. A
   * session re-ran one grep 6 times with byte-identical output; the count
   * limit (8) never fired. Identical output is proof the call is pointless,
   * so this streak blocks earlier than the count limit (status polling
   * exempt: its result legitimately changes).
   */
  private identicalResultRun = 0;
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
    this.identicalRun = signature === this.lastSignature ? this.identicalRun + 1 : 1;
    this.lastSignature = signature;
    if (this.identicalRun === 1) this.consecutiveBlocks = 0;
    const command = bashCommand(toolName, input);
    const polling = command !== undefined && STATUS_POLL.test(command);
    const limit = polling
      ? this.config.maxIdenticalConsecutive * STATUS_POLL_LIMIT_FACTOR
      : this.config.maxIdenticalConsecutive;
    const identicalResultEarly =
      !polling &&
      this.config.identicalResultBlockAfter > 0 &&
      this.identicalRun > 1 &&
      this.identicalResultRun + 1 >= this.config.identicalResultBlockAfter;
    if (this.identicalRun > limit || identicalResultEarly) {
      // The model kept regenerating the same blocked call (one session did it
      // ~600 times, burning a turn per attempt). After enough consecutive
      // blocks, stop the agent instead of feeding the loop another turn.
      this.consecutiveBlocks += 1;
      const escalate =
        this.config.terminateAfterRepeatedBlocks > 0 &&
        this.consecutiveBlocks >= this.config.terminateAfterRepeatedBlocks;
      return {
        block: true,
        reason: `${
          identicalResultEarly
            ? `Blocked: this ${toolName} call returned a byte-identical result ${this.identicalResultRun + 1} times in a row; running it again cannot change anything. Inspect the previous result and change approach.`
            : `Blocked: identical ${toolName} call (same arguments) repeated ${this.identicalRun} times in a row. Its result will not change; inspect the previous result and change approach.`
        }${this.previousResultNote(signature)}${
          escalate
            ? " This call has been blocked repeatedly with no change, so the agent is being stopped. Summarise what happened and what you were trying to do, then stop."
            : ""
        }`,
        ...(escalate ? { terminate: true } : {}),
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
          reason: `Blocked: \`${command.slice(0, 120)}\` just timed out. Re-running it unchanged will do the same; narrow it (e.g. a single test file) or pass a larger explicit timeout.`,
        };
      }
      this.interrupted = undefined;
    }
    if (timeout === undefined && runsTestOrBuild(command)) args.timeout = this.config.testCommandTimeoutSec;
    return undefined;
  }

  /** The previous identical call's result, quoted so the model sees it was already answered (e.g. a recorded claim id). */
  private previousResultNote(signature: string): string {
    if (this.lastResult?.signature !== signature) return "";
    const text = this.lastResult.text.replace(/\s+/g, " ").trim();
    return text ? ` That call already returned: "${text.slice(0, 240)}"` : "";
  }

  /** Record how a tool call ended. */
  onToolResult(toolName: string, input: unknown, isError: boolean, text: string): void {
    if (!this.config.enabled) return;
    // A block's own message must not replace the real result it would quote.
    if (!text.startsWith("Blocked:")) {
      const signature = `${toolName}\u0000${stableStringify(input)}`;
      if (this.lastResult?.signature === signature && this.lastResult.text === text) {
        this.identicalResultRun += 1;
      } else {
        this.identicalResultRun = 0;
      }
      this.lastResult = { signature, text };
    }
    const command = bashCommand(toolName, input);
    if (command === undefined) return;
    // Only a timeout counts: "Command aborted" is the user pressing Esc, and
    // re-running after that is a deliberate choice, not a loop.
    if (isError && TIMED_OUT.test(text)) {
      const timeout = (input as { timeout?: unknown }).timeout;
      this.interrupted = { command, timeout: typeof timeout === "number" ? timeout : undefined, otherCalls: 0 };
    } else if (this.interrupted?.command === command) {
      this.interrupted = undefined;
    }
  }
}

interface ToolHookHost {
  on(
    event: "tool_call",
    handler: (event: { toolName: string; input: unknown }) => Promise<ToolCallVerdict | undefined>,
  ): unknown;
  on(
    event: "tool_result",
    handler: (event: { toolName: string; input: unknown; isError: boolean; content?: unknown[] }) => Promise<void>,
  ): unknown;
}

/** Attach one guard to a live session's tool_call / tool_result hooks. */
export function registerToolCallGuard(pi: ToolHookHost, guard: ToolCallGuard = new ToolCallGuard()): ToolCallGuard {
  pi.on("tool_call", async (event) => guard.onToolCall(String(event.toolName), event.input));
  pi.on("tool_result", async (event) => {
    const text = ((event.content ?? []) as { type?: string; text?: string }[])
      .map((part) => (part?.type === "text" ? (part.text ?? "") : ""))
      .join("\n");
    guard.onToolResult(String(event.toolName), event.input, !!event.isError, text);
  });
  return guard;
}
