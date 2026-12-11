/**
 * Context meter formatting: the progress bar, percent, used/window, prompt-cache
 * rate and biggest token consumers shown in the middle of the status line.
 *
 * Pure. It only formats numbers the controller already computed (once per
 * request) — no token counting, no I/O.
 */

import { formatTokens } from "../context/capability.ts";
import type { ContextMeterStatus } from "../context/composition.ts";
import { CONTEXT_PRESSURE_RATIO } from "../context/usage.ts";
import type { StatusBarConfig } from "./config.ts";
import type { ContextWindowStatus } from "./state.ts";

export const BAR_CELLS = 10;
const BAR_OPEN = "▕";
const BAR_CLOSE = "▏";
const FILLED = "█";
const EMPTY = "░";

/**
 * How many of `cells` are filled for `fraction` of the window: proportional,
 * clamped to 0..cells, and never 0 for a non-empty context (a bar that reads
 * empty while tokens are in use hides the very thing it is for).
 */
export function barFill(fraction: number, cells: number = BAR_CELLS): number {
  if (!Number.isFinite(fraction) || fraction <= 0) return 0;
  return Math.min(cells, Math.max(1, Math.round(fraction * cells)));
}

export function renderBar(fraction: number, cells: number = BAR_CELLS): string {
  if (cells <= 0) return "";
  const filled = barFill(fraction, cells);
  return `${BAR_OPEN}${FILLED.repeat(filled)}${EMPTY.repeat(cells - filled)}${BAR_CLOSE}`;
}

/** One step of progressive elision for the meter, richest first. */
export interface MeterLevel {
  /** Bar width in cells; 0 drops the bar. */
  bar: number;
  /** Show used/window beside the percent. */
  used: boolean;
  cache: "full" | "short" | "none";
  top: boolean;
}

export const METER_LEVELS: readonly MeterLevel[] = [
  { bar: BAR_CELLS, used: true, cache: "full", top: true },
  { bar: BAR_CELLS, used: true, cache: "full", top: false },
  { bar: BAR_CELLS, used: true, cache: "short", top: false },
  { bar: BAR_CELLS, used: true, cache: "none", top: false },
  { bar: 6, used: true, cache: "none", top: false },
  { bar: 0, used: true, cache: "none", top: false },
  { bar: 0, used: false, cache: "none", top: false },
];

/** Index of the level the layout settles on while it drops left-hand segments. */
export const COMPACT_LEVEL = 4;

function pctText(value: number): string {
  return `${Math.round(Math.max(0, value))}%`;
}

function cacheText(meter: ContextMeterStatus | undefined, kind: "full" | "short"): string {
  if (!meter || meter.requests <= 0 || meter.cacheLastPct === undefined) return "cache –";
  const last = pctText(meter.cacheLastPct);
  const session = meter.cacheSessionPct === undefined ? undefined : pctText(meter.cacheSessionPct);
  if (kind === "full" && meter.requests > 1 && session !== undefined && session !== last) {
    return `cache ${last} (avg ${session})`;
  }
  return `cache ${last}`;
}

function topText(meter: ContextMeterStatus | undefined): string {
  const shown = (meter?.top ?? []).filter((t) => t.pct >= 1).slice(0, 2);
  if (shown.length === 0) return "";
  const parts = shown.map((t) => `${t.label} ${Math.round(t.pct)}%`);
  return `${meter?.estimated ? "~" : ""}top: ${parts.join(" · ")}`;
}

/** Format the meter at one elision level. Returns "" when there is nothing to show. */
export function formatMeter(
  context: ContextWindowStatus,
  meter: ContextMeterStatus | undefined,
  level: MeterLevel,
  config: Pick<StatusBarConfig, "showCache" | "showContextTop">,
): string {
  const used = Math.max(0, Number.isFinite(context.usedTokens) ? context.usedTokens : 0);
  const windowTokens = Number.isFinite(context.windowTokens) ? Math.max(0, context.windowTokens) : 0;
  const known = windowTokens > 0;
  const fraction = known ? used / windowTokens : 0;
  const mark = context.note ? "~" : "";
  const pressure = known && fraction >= CONTEXT_PRESSURE_RATIO ? "!" : "";

  const pct = known ? `${mark}${pctText(fraction * 100)}${pressure}` : `${mark}–%`;
  const parts: string[] = [];
  const bar = renderBar(fraction, level.bar);
  parts.push(bar ? `${bar} ${pct}` : pct);
  if (level.used) {
    parts.push(
      known
        ? `${formatTokens(Math.round(used))}/${formatTokens(Math.round(windowTokens))}`
        : formatTokens(Math.round(used)),
    );
  }
  const head = parts.join(" ");

  const extras: string[] = [];
  if (level.cache !== "none" && config.showCache) extras.push(cacheText(meter, level.cache));
  if (level.top && config.showContextTop) {
    const top = topText(meter);
    if (top) extras.push(top);
  }
  return [head, ...extras].join("  ");
}
