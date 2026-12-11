/**
 * Pure, mostly-pure status footer renderer.
 *
 * `renderStatus(state, width, config)` turns the structured `HarnessStatusState`
 * into a single line. It NEVER executes git, network, or expensive token work —
 * the footer reads precomputed state only.
 *
 * Three zones: left (directory/repo/worktree/branch), center (the context
 * meter from ./meter.ts, centered in the line), right (model, throughput,
 * task, wait). Without a context reading the line is the old left-joined form.
 *
 * Responsive layout: segments have an explicit priority (highest first):
 * throughput, model, branch, worktree, repository, directory. At narrower
 * widths we abbreviate paths then elide segments from the lowest priority,
 * always preserving model + TPS as long as practical. We never allow the line
 * to wrap; the final fallback truncates to the terminal width.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatWaitingFor } from "../gateway/admissionNotice.ts";
import type { StatusBarConfig } from "./config.ts";
import { COMPACT_LEVEL, METER_LEVELS, formatMeter } from "./meter.ts";
import type { HarnessStatusState, TaskState, WaitState } from "./state.ts";

const SEP = " │ ";

export interface RenderSegment {
  /** Display text (no ANSI). */
  text: string;
  /** Lower priority drops first. */
  priority: number;
}

/**
 * Render the status line. Returns a plain string (no ANSI); the footer layer
 * applies theme styling. Never throws — on any unexpected input returns "".
 */
export function renderStatus(
  state: HarnessStatusState,
  width: number,
  config: StatusBarConfig,
  nowMs: number = Date.now(),
): string {
  try {
    return renderUnsafe(state, width, config, nowMs);
  } catch {
    return "";
  }
}

function renderUnsafe(state: HarnessStatusState, width: number, config: StatusBarConfig, nowMs: number): string {
  const maxWidth = Math.max(0, width);

  const throughputFull = formatThroughput(state, true, config);
  const throughputShort = formatThroughput(state, false, config);

  // Build the full and abbreviated segment lists (respecting config toggles).
  const full: RenderSegment[] = [];
  const short: RenderSegment[] = [];

  if (config.showDirectory && state.cwd) {
    full.push({ text: abbreviateHome(state.cwd), priority: 0 });
    short.push({ text: leafOf(state.cwd), priority: 0 });
  }
  if (config.showRepository && state.repository) {
    full.push({ text: state.repository, priority: 1 });
    short.push({ text: shortRepo(state.repository), priority: 1 });
  }
  if (config.showWorktree && state.worktree) {
    full.push({ text: state.worktree, priority: 2 });
    short.push({ text: state.worktree, priority: 2 });
  }
  if (config.showBranch) {
    const ref = formatBranch(state);
    if (ref) {
      full.push({ text: ref, priority: 3 });
      short.push({ text: ref, priority: 3 });
    }
  }
  if (config.showModel && state.model) {
    full.push({ text: formatModel(state), priority: 5 });
    short.push({ text: state.model, priority: 5 });
  }
  if (config.showThroughput && throughputFull) {
    full.push({ text: throughputFull, priority: 6 });
    short.push({ text: throughputShort ?? throughputFull, priority: 6 });
  }
  if (config.showTask && state.task) {
    full.push({ text: formatTask(state.task, 32), priority: 7 });
    short.push({ text: formatTask(state.task, 0), priority: 7 });
  }
  const mission = state.task?.missionStatus;
  if (mission && config.showMissionStatus) {
    full.push({
      text: `${mission.live ? `${mission.live} · ` : ""}${mission.token} · why ${mission.reason} · next ${mission.next}`,
      priority: 10,
    });
    short.push({ text: mission.live ?? mission.token, priority: 10 });
  } else if (mission?.token.includes("PAUSED")) {
    // The strip carries no resume hint, so a paused mission keeps one here even in the lean bar.
    full.push({ text: `${mission.token} · ${mission.next}`, priority: 10 });
    const hint = /\/mission resume \S+/.exec(mission.next)?.[0];
    short.push({ text: hint ? `${mission.token} · ${hint}` : mission.token, priority: 10 });
  }
  if (config.showWait && state.wait) {
    const wait = formatWait(state.wait, nowMs);
    full.push({ text: wait, priority: 8 });
    short.push({ text: wait, priority: 8 });
  }

  // Progressive elision: try each stage until it fits. Left zone = directory,
  // repository, worktree, branch (priorities 0-3); right zone = model onward
  // (5+); the context meter (priority 4) sits between them, centered.
  const meterOn = config.showContext && state.context !== undefined;
  const levels = METER_LEVELS;
  const stages: Stage[] = [];
  const at = (segs: RenderSegment[], level: number | null) => stages.push({ segs, level: meterOn ? level : null });
  at(full, 0);
  at(short, 0);
  if (meterOn) {
    for (let level = 1; level <= COMPACT_LEVEL; level++) at(short, level);
  }
  // Drop directory, then repository, then worktree, then branch.
  for (const min of [1, 2, 3, 4])
    at(
      short.filter((s) => s.priority >= min),
      COMPACT_LEVEL,
    );
  if (meterOn) {
    for (let level = COMPACT_LEVEL + 1; level < levels.length; level++) {
      at(
        short.filter((s) => s.priority >= 4),
        level,
      );
    }
  }
  // Then the meter goes, then model, throughput, task — the wait reason
  // outlives all of them, because it is the only segment that explains an idle
  // session.
  for (const min of [5, 6, 7, 8]) stages.push({ segs: short.filter((s) => s.priority >= min), level: null });
  if (state.task?.missionStatus) {
    for (const min of [9, 10]) stages.push({ segs: short.filter((s) => s.priority >= min), level: null });
  }

  for (const stage of stages) {
    const line = composeStage(stage, state, width, config);
    if (line !== null && visibleWidth(line) <= maxWidth) return line;
  }

  // Irreducible core (the wait reason, else model + tps). Truncate as a last
  // resort so the line never wraps.
  const last = stages[stages.length - 1]!;
  const core = assemble(last.segs);
  if (visibleWidth(core) <= maxWidth) return core;
  return truncateToWidth(core, maxWidth, "…");
}

interface Stage {
  segs: RenderSegment[];
  /** Index into METER_LEVELS, or null for no meter. */
  level: number | null;
}

/** Two spaces keep the zones visibly apart. */
const ZONE_GAP = 2;

function composeStage(stage: Stage, state: HarnessStatusState, width: number, config: StatusBarConfig): string | null {
  const context = state.context;
  if (stage.level === null || !context) return assemble(stage.segs);
  const center = formatMeter(context, state.meter, METER_LEVELS[stage.level]!, config);
  const left = assemble(stage.segs.filter((s) => s.priority < 4));
  const right = assemble(stage.segs.filter((s) => s.priority >= 4));
  return composeZones(left, center, right, Math.max(0, width));
}

/**
 * Lay out left / center / right on one line of `width` columns. The center is
 * placed at the middle of the line when the neighbours leave room, otherwise
 * as close to it as they allow. Returns null when the three cannot fit.
 */
export function composeZones(left: string, center: string, right: string, width: number): string | null {
  const lw = visibleWidth(left);
  const cw = visibleWidth(center);
  const rw = visibleWidth(right);
  const minStart = lw + (lw > 0 ? ZONE_GAP : 0);
  const maxStart = width - rw - (rw > 0 ? ZONE_GAP : 0) - cw;
  if (minStart > maxStart) return null;
  const ideal = Math.floor((width - cw) / 2);
  const start = Math.min(maxStart, Math.max(minStart, ideal));
  let line = `${left}${" ".repeat(start - lw)}${center}`;
  if (rw > 0) line += `${" ".repeat(width - rw - (start + cw))}${right}`;
  return line;
}

function assemble(segments: RenderSegment[]): string {
  return segments
    .filter((s) => s.text.length > 0)
    .map((s) => s.text)
    .join(SEP);
}

function abbreviateHome(path: string): string {
  const home = homeDir();
  if (!home) return path;
  if (path === home) return "~";
  if (path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)) return `~${path.slice(home.length)}`;
  return path;
}

function leafOf(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : path;
}

function shortRepo(repo: string): string {
  const parts = repo.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : repo;
}

function formatModel(state: HarnessStatusState): string {
  if (state.provider && state.provider !== state.model) return `${state.provider}/${state.model}`;
  return state.model!;
}

function formatBranch(state: HarnessStatusState): string | null {
  if (state.branch) return state.branch;
  if (state.detachedHead) return `@${state.detachedHead}`;
  return null;
}

function formatThroughput(state: HarnessStatusState, full: boolean, config: StatusBarConfig): string | null {
  const t = state.throughput;
  if (!config.showThroughput) return null;
  const rate =
    t.phase === "streaming"
      ? t.currentTokensPerSecond
      : t.phase === "idle"
        ? t.lastCompletedTokensPerSecond
        : undefined;
  if (t.phase === "waiting") return full ? "⚡ … t/s" : "⚡…";
  if (rate == null) return null; // unavailable / nothing to show
  if (full) return `⚡ ${rate.toFixed(1)} t/s`;
  return `⚡${Math.round(rate)} t/s`;
}

/**
 * "WI-12 implement · add retry to the gateway" — the abbreviated form drops the
 * goal label, which is the first part worth losing under width pressure.
 */
function formatTask(task: TaskState, labelBudget: number): string {
  const head = `${task.workItemId} ${task.phase}`;
  if (labelBudget <= 0 || !task.label) return head;
  const label = task.label.length > labelBudget ? task.label.slice(0, labelBudget).trimEnd() : task.label;
  return `${head} · ${label}`;
}

/**
 * "⏳ gateway 30s · queue_timeout" — rendered at the highest priority, so it is
 * the last segment standing as the terminal narrows.
 */
/**
 * Spinner frames for a hold. A still glyph reads as a hang, and a hold can now
 * run for minutes (the gateway budget is unlimited), so the segment has to look
 * alive. The frame is derived from the clock rather than an internal counter so
 * `renderStatus` stays pure.
 */
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_PERIOD_MS = 250;

function spinnerFrame(nowMs: number): string {
  const index = Math.floor(Math.max(0, nowMs) / SPINNER_PERIOD_MS) % SPINNER_FRAMES.length;
  return SPINNER_FRAMES[index] ?? SPINNER_FRAMES[0]!;
}

function formatWait(wait: WaitState, nowMs: number): string {
  const parts: string[] = [wait.kind];
  if (wait.untilMs != null) {
    const remainingMs = Math.max(0, wait.untilMs - nowMs);
    parts.push(`${Math.ceil(remainingMs / 1000)}s`);
  }
  const head = parts.join(" ");
  // Queue position beats the reason: it answers "is this moving?", which the
  // reason ("queue_timeout") never does.
  const detail =
    wait.queued != null ? `queue ${wait.queued}${wait.queueLimit != null ? `/${wait.queueLimit}` : ""}` : wait.detail;
  const spinner = spinnerFrame(nowMs);
  // How long the outage has lasted, once it is long enough to matter.
  const lasted =
    wait.sinceMs != null && nowMs - wait.sinceMs >= 60_000 ? `for ${formatWaitingFor(nowMs - wait.sinceMs)}` : "";
  const tail = [detail, lasted].filter(Boolean).join(" · ");
  return tail ? `${spinner} ${head} · ${tail}` : `${spinner} ${head}`;
}

let cachedHome: string | undefined;
function homeDir(): string | undefined {
  if (cachedHome !== undefined) return cachedHome;
  try {
    cachedHome = process.env.HOME || process.env.USERPROFILE || "";
  } catch {
    cachedHome = "";
  }
  return cachedHome || undefined;
}
