/**
 * verify_ci: the pull request's CI checks, waited for until they settle.
 *
 * Uses `gh pr checks` (Woodpecker and other CI systems report there as commit
 * statuses). Pending checks are polled until none is pending or the time is up; a
 * timeout is a failed check, never a pass. No PR, or no checks at all, is reported
 * as such so the agent can say "no CI" truthfully rather than guess.
 */
import { execFile } from "node:child_process";

export interface CiCheck {
  name: string;
  bucket: string;
  state: string;
  link?: string;
}

export interface CiReport {
  ok: boolean;
  target: string;
  checks: CiCheck[];
  error?: string;
  waitedMs: number;
}

function gh(args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile("gh", args, { cwd, timeout: 60_000, maxBuffer: 4_000_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, out: String(stdout), err: String(stderr) });
    });
  });
}

export async function verifyCi(opts: {
  cwd: string;
  pr?: string;
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
}): Promise<CiReport> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 30 * 60_000;
  const pollMs = opts.pollMs ?? 30_000;
  const target = opts.pr ?? "current branch";
  if (opts.pr !== undefined && !/^(\d+|[A-Za-z0-9._/-]+|https:\/\/\S+)$/.test(opts.pr))
    return { ok: false, target, checks: [], error: `invalid pr ${JSON.stringify(opts.pr)}`, waitedMs: 0 };
  for (;;) {
    const args = ["pr", "checks", ...(opts.pr ? [opts.pr] : []), "--json", "name,state,bucket,link"];
    const r = await gh(args, opts.cwd);
    let checks: CiCheck[] = [];
    try {
      checks = JSON.parse(r.out) as CiCheck[];
    } catch {
      const msg = (r.err || r.out).trim().slice(0, 300) || `gh exit ${r.code}`;
      // A network blip is retried until the timeout; anything else (no PR, not a repo, no gh) is an answer.
      const transient =
        /error connecting|timed? ?out|connection (reset|refused)|temporary failure|HTTP 5\d\d|rate limit/i.test(msg);
      if (!transient || Date.now() - started + pollMs > timeoutMs || opts.signal?.aborted)
        return { ok: false, target, checks: [], error: msg, waitedMs: Date.now() - started };
      await new Promise((res) => setTimeout(res, pollMs));
      continue;
    }
    const waitedMs = Date.now() - started;
    if (checks.length === 0) return { ok: false, target, checks, error: "the pull request has no CI checks", waitedMs };
    const pending = checks.some((c) => c.bucket === "pending");
    if (!pending) {
      const ok = checks.every((c) => c.bucket === "pass" || c.bucket === "skipping");
      return { ok, target, checks, waitedMs };
    }
    if (waitedMs + pollMs > timeoutMs || opts.signal?.aborted)
      return {
        ok: false,
        target,
        checks,
        error: `checks still pending after ${Math.round(waitedMs / 60_000)} min`,
        waitedMs,
      };
    await new Promise((res) => setTimeout(res, pollMs));
  }
}

export function formatCiReport(r: CiReport): string {
  const lines = [`verify_ci ${r.ok ? "PASS" : "FAIL"} (${r.target})${r.error ? `: ${r.error}` : ""}`];
  for (const c of r.checks) lines.push(`  ${c.bucket.padEnd(8)} ${c.name}${c.link ? `  ${c.link}` : ""}`);
  if (!r.ok && r.checks.some((c) => c.bucket === "fail"))
    lines.push("Open each failing check's log, fix the cause in the code, push, and call verify_ci again.");
  if (r.error?.includes("no pull requests") || r.error?.includes("no CI checks"))
    lines.push(
      "If this repository really has no CI, say so in the report; otherwise push the branch and open the PR first.",
    );
  return lines.join("\n");
}
