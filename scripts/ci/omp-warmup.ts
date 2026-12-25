/**
 * Start the real omp once before the tests do. CI installs omp afresh, so the first start reads its whole source
 * tree from a cold disk; on a busy agent that took longer than the 60 s the tests then allowed (pipeline 701), while every
 * later start was quick. Never fails: the tests decide, and the line printed here tells a slow agent from a hang.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { negotiateOmp } from "../../src/omp/index.ts";

const home = mkdtempSync(join(tmpdir(), "omp-warmup-"));
const started = Date.now();
const result = await negotiateOmp({
  launch: {
    command: process.env.OMP_BIN ?? "",
    args: (process.env.OMP_BIN_ARGS ?? "").split(/\s+/).filter(Boolean),
  },
  // Dummy key only satisfies omp's startup model check; the handshake sends no prompt, so no model call occurs.
  env: { ...process.env, HOME: home, ANTHROPIC_API_KEY: "sk-dummy-not-used" },
  cwd: home,
  timeoutMs: 300_000,
}).catch((error: unknown) => ({ kind: "error", detail: String(error) }));
const detail = "detail" in result ? ` (${result.detail})` : "";
console.log(`omp warm-up: ${result.kind}${detail} after ${((Date.now() - started) / 1000).toFixed(1)}s`);
rmSync(home, { recursive: true, force: true });
