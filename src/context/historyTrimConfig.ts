/**
 * History-trim configuration.
 *
 * Env-driven with safe defaults, following the status-bar convention
 * (`src/status/config.ts`). Trimming is on by default; `PI_HISTORY_TRIM_ENABLED=0`
 * turns the `context` handler into a no-op.
 */

export interface HistoryTrimConfig {
  enabled: boolean;
  /**
   * Keep window: the most recent N tool results (with the assistant message that issued them)
   * are never touched. Default 8: the model is usually still working with the last few
   * outputs (read, then edit, then test), and everything older is reachable again by
   * re-reading the file or re-running the command.
   */
  keepToolResults: number;
  /**
   * Optional extra keep window: also protect the last N user turns. Default 0 (off) because
   * in agentic sessions one user turn spans hundreds of tool calls, which would protect
   * nearly the whole history. When > 0 the window reaches back as far as either rule.
   */
  keepUserTurns: number;
  /** Tool results with more text than this (chars) are head/tail elided. */
  minResultChars: number;
  /** Bulky tool-call argument strings longer than this (chars) are replaced by a placeholder. */
  minArgChars: number;
  /**
   * Boundary step, in chars saved. The elision boundary only advances once eliding further
   * would save at least this many more chars (~ step/3.9 tokens), then moves all at once.
   */
  stepChars: number;
  /** Head chars kept from an elided tool result. */
  headChars: number;
  /** Tail chars kept from an elided tool result. */
  tailChars: number;
}

export const DEFAULT_HISTORY_TRIM_CONFIG: HistoryTrimConfig = {
  enabled: true,
  keepToolResults: 8,
  keepUserTurns: 0,
  minResultChars: 3000,
  minArgChars: 1500,
  stepChars: 40_000,
  headChars: 800,
  tailChars: 800,
};

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value == null) return fallback;
  const v = value.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return fallback;
}

function int(value: string | undefined, fallback: number, min: number): number {
  if (value == null || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

const ENV = {
  enabled: "PI_HISTORY_TRIM_ENABLED",
  keepToolResults: "PI_HISTORY_TRIM_KEEP_TOOL_RESULTS",
  keepUserTurns: "PI_HISTORY_TRIM_KEEP_USER_TURNS",
  minResultChars: "PI_HISTORY_TRIM_MIN_RESULT_CHARS",
  minArgChars: "PI_HISTORY_TRIM_MIN_ARG_CHARS",
  stepChars: "PI_HISTORY_TRIM_STEP_CHARS",
  headChars: "PI_HISTORY_TRIM_HEAD_CHARS",
  tailChars: "PI_HISTORY_TRIM_TAIL_CHARS",
} as const;

/** Resolve history-trim config from the environment, falling back to defaults. */
export function resolveHistoryTrimConfig(env: Record<string, string | undefined> = process.env): HistoryTrimConfig {
  const base = DEFAULT_HISTORY_TRIM_CONFIG;
  return {
    enabled: bool(env[ENV.enabled], base.enabled),
    keepToolResults: int(env[ENV.keepToolResults], base.keepToolResults, 1),
    keepUserTurns: int(env[ENV.keepUserTurns], base.keepUserTurns, 0),
    minResultChars: int(env[ENV.minResultChars], base.minResultChars, 1),
    minArgChars: int(env[ENV.minArgChars], base.minArgChars, 1),
    stepChars: int(env[ENV.stepChars], base.stepChars, 1),
    headChars: int(env[ENV.headChars], base.headChars, 0),
    tailChars: int(env[ENV.tailChars], base.tailChars, 0),
  };
}
