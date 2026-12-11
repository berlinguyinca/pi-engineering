/**
 * Live status-bar configuration.
 *
 * Follows the harness's existing configuration convention (env-var driven with
 * safe defaults, mirroring the Generation Guard `PI_GUARD_*` config). The footer is enabled by default; set
 * `PI_STATUS_BAR_ENABLED=0` to disable it entirely.
 */

export interface StatusBarConfig {
  enabled: boolean;

  showDirectory: boolean;
  showRepository: boolean;
  showWorktree: boolean;
  showBranch: boolean;
  showModel: boolean;
  /** The context meter: progress bar, percent, used/window. */
  showContext: boolean;
  /** Prompt-cache hit rate beside the meter. */
  showCache: boolean;
  /** The biggest token consumers (`top: write args 31% · bash out 18%`) beside the meter. */
  showContextTop: boolean;
  showThroughput: boolean;
  /** Show the engineering task in flight. */
  showTask: boolean;
  /** Show the mission's `token · why · next` text (a paused mission's resume hint always shows). */
  showMissionStatus: boolean;
  /** Show why the runtime is waiting. */
  showWait: boolean;

  /** Rolling throughput window in ms (spec default 2500). */
  throughputWindowMs: number;
  /** Max TUI redraw rate in ms while streaming (spec ~4-8 Hz => 125-250ms). */
  refreshMs: number;
  /** How long a cached Git context is trusted before a background re-resolve. */
  gitCacheTtlMs: number;
  /** Minimum chars of streamed delta buffered before a fallback estimate sample. */
  estimateBatchChars: number;
  /** Characters per token used by the lightweight fallback estimate. */
  estimateCharsPerToken: number;
}

/**
 * Lean by default: repository/worktree duplicate the directory and branch,
 * throughput redraws on every streamed delta, and the task/mission text repeats
 * the mission strip. Each stays one `PI_STATUS_BAR_SHOW_*=1` away.
 */
export const DEFAULT_STATUS_BAR_CONFIG: StatusBarConfig = {
  enabled: true,
  showDirectory: true,
  showRepository: false,
  showWorktree: false,
  showBranch: true,
  showModel: true,
  showContext: true,
  showCache: true,
  showContextTop: true,
  showThroughput: false,
  showTask: false,
  showMissionStatus: false,
  showWait: true,
  throughputWindowMs: 2500,
  refreshMs: 150,
  gitCacheTtlMs: 30_000,
  estimateBatchChars: 32,
  estimateCharsPerToken: 4,
};

/** Every segment on: for tests and operators who want the full line. */
export const FULL_STATUS_BAR_CONFIG: StatusBarConfig = {
  ...DEFAULT_STATUS_BAR_CONFIG,
  showRepository: true,
  showWorktree: true,
  showThroughput: true,
  showTask: true,
  showMissionStatus: true,
};

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value == null) return fallback;
  const v = value.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return fallback;
}

function int(value: string | undefined, fallback: number): number {
  if (value == null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

const ENV = {
  enabled: "PI_STATUS_BAR_ENABLED",
  directory: "PI_STATUS_BAR_SHOW_DIRECTORY",
  repository: "PI_STATUS_BAR_SHOW_REPOSITORY",
  worktree: "PI_STATUS_BAR_SHOW_WORKTREE",
  branch: "PI_STATUS_BAR_SHOW_BRANCH",
  model: "PI_STATUS_BAR_SHOW_MODEL",
  context: "PI_STATUS_BAR_SHOW_CONTEXT",
  cache: "PI_STATUS_BAR_SHOW_CACHE",
  contextTop: "PI_STATUS_BAR_SHOW_CONTEXT_TOP",
  throughput: "PI_STATUS_BAR_SHOW_THROUGHPUT",
  task: "PI_STATUS_BAR_SHOW_TASK",
  missionStatus: "PI_STATUS_BAR_SHOW_MISSION_STATUS",
  wait: "PI_STATUS_BAR_SHOW_WAIT",
  windowMs: "PI_STATUS_BAR_WINDOW_MS",
  refreshMs: "PI_STATUS_BAR_REFRESH_MS",
  gitTtlMs: "PI_STATUS_BAR_GIT_TTL_MS",
} as const;

/** Resolve status-bar config from environment, falling back to defaults. */
export function resolveStatusBarConfig(env: Record<string, string | undefined> = process.env): StatusBarConfig {
  const base = DEFAULT_STATUS_BAR_CONFIG;
  return {
    enabled: bool(env[ENV.enabled], base.enabled),
    showDirectory: bool(env[ENV.directory], base.showDirectory),
    showRepository: bool(env[ENV.repository], base.showRepository),
    showWorktree: bool(env[ENV.worktree], base.showWorktree),
    showBranch: bool(env[ENV.branch], base.showBranch),
    showModel: bool(env[ENV.model], base.showModel),
    showContext: bool(env[ENV.context], base.showContext),
    showCache: bool(env[ENV.cache], base.showCache),
    showContextTop: bool(env[ENV.contextTop], base.showContextTop),
    showThroughput: bool(env[ENV.throughput], base.showThroughput),
    showTask: bool(env[ENV.task], base.showTask),
    showMissionStatus: bool(env[ENV.missionStatus], base.showMissionStatus),
    showWait: bool(env[ENV.wait], base.showWait),
    throughputWindowMs: int(env[ENV.windowMs], base.throughputWindowMs),
    refreshMs: int(env[ENV.refreshMs], base.refreshMs),
    gitCacheTtlMs: int(env[ENV.gitTtlMs], base.gitCacheTtlMs),
    estimateBatchChars: base.estimateBatchChars,
    estimateCharsPerToken: base.estimateCharsPerToken,
  };
}
