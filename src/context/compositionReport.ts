/**
 * Plain-text token breakdown for `/context`: current request by category,
 * session burn by category, cache rate, and declared-but-never-called tools.
 */

/** Exact token count with thousands separators: the report is for optimizing, so no rounding to "2k". */
const formatTokens = (n: number): string => Math.round(n).toLocaleString("en-US");
import { type CategoryCounts, type LedgerSnapshot, categoryLabel } from "./composition.ts";

const MAX_ROWS = 14;

function pct(part: number, whole: number): string {
  return whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "-";
}

function rate(value: number | undefined): string {
  return value === undefined ? "-" : `${Math.round(value * 100)}%`;
}

function table(counts: CategoryCounts, total: number, mark: string): string[] {
  const rows = Object.entries(counts)
    .filter(([, t]) => t > 0)
    .sort((a, b) => b[1] - a[1]);
  const shown = rows.slice(0, MAX_ROWS);
  const rest = rows.slice(MAX_ROWS);
  const width = Math.max(8, ...shown.map(([k]) => categoryLabel(k).length));
  const lines = shown.map(
    ([key, t]) =>
      `  ${categoryLabel(key).padEnd(width)}  ${`${mark}${formatTokens(Math.round(t))}`.padStart(10)}  ${pct(t, total).padStart(6)}`,
  );
  if (rest.length > 0) {
    const sum = rest.reduce((s, [, t]) => s + t, 0);
    lines.push(
      `  ${`(+${rest.length} more)`.padEnd(width)}  ${`${mark}${formatTokens(Math.round(sum))}`.padStart(10)}  ${pct(sum, total).padStart(6)}`,
    );
  }
  return lines;
}

export function formatCompositionReport(snapshot: LedgerSnapshot): string[] {
  const lines: string[] = [];
  const current = snapshot.current;
  const mark = current?.estimated ? "~" : "";
  lines.push("", `=== Current request by category${current?.estimated ? " (estimate: 4 chars/token)" : ""} ===`);
  if (current && current.totalTokens > 0) {
    lines.push(...table(current.tokens, current.totalTokens, mark));
    const declarations = Object.entries(current.tokens)
      .filter(([k]) => k.startsWith("tool:") || k === "system:tools")
      .reduce((sum, [, t]) => sum + t, 0);
    lines.push(
      `  tool declarations: ${mark}${formatTokens(Math.round(declarations))} tokens (${pct(declarations, current.totalTokens)})`,
      `  total ${mark}${formatTokens(Math.round(current.totalTokens))} tokens`,
    );
  } else {
    lines.push("  no request observed yet");
  }

  lines.push("", `=== Session burn: tokens re-sent per category over ${snapshot.requests} request(s) ===`);
  if (snapshot.requests > 0 && snapshot.burnTotal > 0) {
    lines.push(...table(snapshot.burn, snapshot.burnTotal, ""));
    lines.push(`  total ${formatTokens(Math.round(snapshot.burnTotal))} input tokens`);
  } else {
    lines.push("  no completed request yet");
  }

  lines.push(
    "",
    "=== Prompt cache ===",
    `  last request: ${rate(snapshot.cache.last)}   session: ${rate(snapshot.cache.session)}` +
      `   (${formatTokens(snapshot.cache.cacheReadTokens)} of ${formatTokens(snapshot.cache.promptTokens)} prompt tokens read from cache)`,
    `  requests: ${snapshot.requests}`,
  );

  lines.push("", "=== Declared tools never called this session ===");
  const declaredCount = Object.keys(snapshot.tools.declared).length;
  if (declaredCount === 0) {
    lines.push("  no tool declarations observed yet");
  } else if (snapshot.tools.unused.length === 0) {
    lines.push(`  none (${declaredCount} declared, all called)`);
  } else {
    const names = snapshot.tools.unused.map((u) => `${u.name} ${formatTokens(Math.round(u.tokensPerRequest))}`);
    lines.push(
      `  ${snapshot.tools.unused.length} of ${declaredCount} declared: ${names.join(", ")}`,
      `  cost: ${formatTokens(Math.round(snapshot.tools.unusedTokensPerRequest))} tokens per request`,
    );
  }
  return lines;
}
