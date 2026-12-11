import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ContextMeterStatus } from "../../src/context/composition.ts";
import {
  DEFAULT_STATUS_BAR_CONFIG,
  FULL_STATUS_BAR_CONFIG,
  type StatusBarConfig,
  resolveStatusBarConfig,
} from "../../src/status/config.ts";
import { composeZones, renderStatus } from "../../src/status/layout.ts";
import { METER_LEVELS, barFill, formatMeter, renderBar } from "../../src/status/meter.ts";
import type { HarnessStatusState } from "../../src/status/state.ts";

process.env.HOME = "/home/u";

const METER: ContextMeterStatus = {
  requests: 3,
  cacheLastPct: 0,
  cacheSessionPct: 0,
  top: [
    { label: "write args", pct: 31 },
    { label: "bash out", pct: 18 },
    { label: "tools", pct: 12 },
  ],
  estimated: false,
};

function state(overrides: Partial<HarnessStatusState> = {}): HarnessStatusState {
  return {
    cwd: "/home/u/src/myrepo",
    branch: "feat/context-meter",
    model: "qwen4",
    provider: "metabolomics",
    context: { usedTokens: 61_000, windowTokens: 131_072 },
    meter: METER,
    throughput: { phase: "idle" },
    ...overrides,
  };
}

const cfg: StatusBarConfig = DEFAULT_STATUS_BAR_CONFIG;

// ─── bar fill ─────────────────────────────────────────────────────────────

test("bar fill: 0 / 50 / 100 / over 100 percent are proportional and clamped", () => {
  assert.equal(renderBar(0), "▕░░░░░░░░░░▏");
  assert.equal(renderBar(0.5), "▕█████░░░░░▏");
  assert.equal(renderBar(1), "▕██████████▏");
  assert.equal(renderBar(1.7), "▕██████████▏", "over 100% clamps the bar");
  assert.equal(barFill(0.25), 3);
  assert.equal(barFill(0.01), 1, "a non-empty context never reads as an empty bar");
  assert.equal(barFill(Number.NaN), 0);
  assert.equal(barFill(-1), 0);
  assert.equal(renderBar(0.5, 6), "▕███░░░▏");
  assert.equal(renderBar(0.5, 0), "");
});

test("meter: percent, used/window and the pressure marker at CONTEXT_PRESSURE_RATIO", () => {
  const level = METER_LEVELS[3]!;
  const at = (used: number) => formatMeter({ usedTokens: used, windowTokens: 100_000 }, undefined, level, cfg);
  assert.equal(at(0), "▕░░░░░░░░░░▏ 0% 0/100k");
  assert.equal(at(50_000), "▕█████░░░░░▏ 50% 50k/100k");
  assert.equal(at(79_000), "▕████████░░▏ 79% 79k/100k");
  assert.equal(at(80_000), "▕████████░░▏ 80%! 80k/100k", "pressure at the existing ratio is flagged");
  assert.equal(at(120_000), "▕██████████▏ 120%! 120k/100k", "over 100% keeps the real percent, bar clamped");
});

test("meter: an unknown window renders without dividing by zero", () => {
  const text = formatMeter({ usedTokens: 5_000, windowTokens: 0 }, undefined, METER_LEVELS[3]!, cfg);
  assert.equal(text, "▕░░░░░░░░░░▏ –% 5k");
});

// ─── cache rate ───────────────────────────────────────────────────────────

test("cache segment: 0%, 75%, and 'cache –' before any request", () => {
  const ctx = { usedTokens: 1000, windowTokens: 10_000 };
  const full = METER_LEVELS[0]!;
  const none = formatMeter(ctx, undefined, full, cfg);
  assert.match(none, /cache –/);
  const zero = formatMeter(ctx, { ...METER, requests: 1, cacheLastPct: 0, cacheSessionPct: 0 }, full, cfg);
  assert.match(zero, /cache 0%/);
  const hits = formatMeter(ctx, { ...METER, requests: 4, cacheLastPct: 75, cacheSessionPct: 60 }, full, cfg);
  assert.match(hits, /cache 75% \(avg 60%\)/);
  const same = formatMeter(ctx, { ...METER, requests: 4, cacheLastPct: 75, cacheSessionPct: 75 }, full, cfg);
  assert.match(same, /cache 75% {2}/);
  assert.doesNotMatch(same, /avg/);
});

test("top consumers: two largest, estimate marked with ~, hidden when they are unknown", () => {
  const ctx = { usedTokens: 1000, windowTokens: 10_000 };
  const full = METER_LEVELS[0]!;
  assert.match(formatMeter(ctx, METER, full, cfg), /top: write args 31% · bash out 18%$/);
  assert.match(formatMeter(ctx, { ...METER, estimated: true }, full, cfg), /~top: write args 31%/);
  assert.doesNotMatch(formatMeter(ctx, { ...METER, top: [] }, full, cfg), /top:/);
});

// ─── layout ───────────────────────────────────────────────────────────────

function meterColumn(line: string): { start: number; end: number } {
  const start = [...line].indexOf("▕");
  assert.ok(start >= 0, `meter present: ${line}`);
  const text = formatMeter(state().context!, METER, METER_LEVELS[0]!, cfg);
  return { start, end: start + visibleWidth(text) };
}

for (const width of [120, 160, 200]) {
  test(`layout: the meter is centered in a ${width}-column line`, () => {
    const line = renderStatus(state({ branch: "main" }), width, cfg);
    assert.match(line, /top: write args/, "full meter at this width");
    assert.equal(visibleWidth(line), width, "zones fill the line");
    const text = [...line];
    const start = text.indexOf("▕");
    // Measure whatever level was chosen at this width: from the bar to the last char before the right zone.
    const right = line.trimEnd().split(/ {2,}/).at(-1)!;
    const meterEnd = line.length - right.length;
    const meterWidth = line.slice(start, meterEnd).trimEnd().length;
    const center = start + meterWidth / 2;
    assert.ok(Math.abs(center - width / 2) <= 1.01, `center ${center} vs ${width / 2} in ${JSON.stringify(line)}`);
    assert.ok(line.startsWith("~/src/myrepo") || line.startsWith("myrepo"), "left zone: directory first");
    assert.match(line, /main/);
    assert.ok(line.endsWith("qwen4"), "right zone: model last");
  });
}

test("layout: a long left zone pushes the meter right of itself instead of dropping data", () => {
  const line = renderStatus(state(), 120, cfg);
  assert.match(line, /top: write args 31% · bash out 18%/);
  assert.ok(line.indexOf("▕") >= "myrepo │ feat/context-meter".length + 2, "never overlaps the left zone");
  assert.ok(line.endsWith("qwen4"));
});

test("layout: full width shows bar, percent, used/window, cache and top consumers in the middle", () => {
  const line = renderStatus(state(), 160, cfg);
  assert.match(line, /▕█████░░░░░▏ 47% 61k\/131k {2}cache 0% {2}top: write args 31% · bash out 18%/);
  const { start } = meterColumn(line);
  assert.ok(start > line.indexOf("feat/context-meter") + "feat/context-meter".length, "after the left zone");
  assert.ok(start < line.indexOf("metabolomics/qwen4"), "before the right zone");
});

test("layout: elision drops top first, then cache, then shrinks the bar, and keeps the percent", () => {
  const seen: string[] = [];
  for (const width of [120, 100, 80, 70, 60, 50, 40, 30, 20]) {
    const line = renderStatus(state(), width, cfg);
    assert.ok(visibleWidth(line) <= width, `fits at ${width}: ${JSON.stringify(line)}`);
    assert.ok(!line.includes("\n"));
    seen.push(line);
  }
  assert.match(seen[0]!, /top:/, "120 keeps top");
  assert.doesNotMatch(seen[2]!, /top:/, "80 dropped top");
  assert.match(seen[2]!, /cache 0%/, "80 still has cache");
  assert.doesNotMatch(seen[3]!, /cache/, "70 dropped cache");
  assert.match(seen[3]!, /▕█████░░░░░▏ 47%/, "70 keeps the full bar");
  assert.match(seen[4]!, /▕███░░░▏ 47%/, "60 shrank the bar");
  for (const line of seen) assert.match(line, /47%/, `percent survives: ${JSON.stringify(line)}`);
});

test("layout: tiny widths never throw or wrap and fall back to the model", () => {
  for (const width of [0, 1, 5, 10, 14]) {
    const line = renderStatus(state(), width, cfg);
    assert.ok(visibleWidth(line) <= width, `fits at ${width}`);
    assert.ok(!line.includes("\n"));
  }
});

test("layout: zones that cannot fit are refused; the center slides between its neighbours", () => {
  assert.equal(composeZones("aaaa", "MMMM", "zzzz", 11), null);
  const slid = composeZones("a".repeat(30), "MMMM", "zz", 40)!;
  assert.equal(visibleWidth(slid), 40);
  assert.ok(slid.indexOf("MMMM") >= 32, "pushed right of the long left zone");
  assert.equal(composeZones("", "MMMM", "", 20), `${" ".repeat(8)}MMMM`);
});

test("layout: no context, no meter — the line is the old left-joined form", () => {
  const line = renderStatus(state({ context: undefined }), 160, cfg);
  assert.equal(line, "~/src/myrepo │ feat/context-meter │ metabolomics/qwen4");
});

test("layout: malformed state never throws", () => {
  const bad = state({ context: { usedTokens: Number.NaN, windowTokens: Number.NaN }, meter: { top: null } as never });
  assert.doesNotThrow(() => renderStatus(bad, 120, cfg));
  assert.doesNotThrow(() => renderStatus(null as never, 120, cfg));
});

test("layout: before the first response the breakdown is marked as an estimate and cache is 'cache –'", () => {
  const line = renderStatus(
    state({ meter: { requests: 0, top: [{ label: "tools", pct: 40 }], estimated: true } }),
    160,
    cfg,
  );
  assert.match(line, /cache –/);
  assert.match(line, /~top: tools 40%/);
});

// ─── config ───────────────────────────────────────────────────────────────

test("config: the meter, cache and top segments are on by default and follow their env keys", () => {
  assert.equal(DEFAULT_STATUS_BAR_CONFIG.showContext, true);
  assert.equal(DEFAULT_STATUS_BAR_CONFIG.showCache, true);
  assert.equal(DEFAULT_STATUS_BAR_CONFIG.showContextTop, true);
  assert.equal(FULL_STATUS_BAR_CONFIG.showCache, true);
  const off = resolveStatusBarConfig({
    PI_STATUS_BAR_SHOW_CONTEXT: "0",
    PI_STATUS_BAR_SHOW_CACHE: "off",
    PI_STATUS_BAR_SHOW_CONTEXT_TOP: "false",
  });
  assert.deepEqual([off.showContext, off.showCache, off.showContextTop], [false, false, false]);
  const some = resolveStatusBarConfig({ PI_STATUS_BAR_SHOW_CACHE: "0" });
  assert.deepEqual([some.showContext, some.showCache, some.showContextTop], [true, false, true]);
});

test("config: PI_STATUS_BAR_SHOW_CACHE / _CONTEXT_TOP remove just their segment from the line", () => {
  const noCache = renderStatus(state(), 160, { ...cfg, showCache: false });
  assert.doesNotMatch(noCache, /cache/);
  assert.match(noCache, /top:/);
  const noTop = renderStatus(state(), 160, { ...cfg, showContextTop: false });
  assert.doesNotMatch(noTop, /top:/);
  assert.match(noTop, /cache 0%/);
  const noMeter = renderStatus(state(), 160, { ...cfg, showContext: false });
  assert.doesNotMatch(noMeter, /▕|cache|top:/);
});
