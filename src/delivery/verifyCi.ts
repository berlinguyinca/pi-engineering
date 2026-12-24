/**
 * verify_ci: the pull request's CI checks, waited for until they settle.
 *
 * Uses `gh pr checks` (Woodpecker and other CI systems report there as commit statuses).
 * A timeout is `unknown`, never a pass. No pull request, or a repository without CI, is
 * `not_applicable`: there is nothing to wait for, and the report has to say that no CI ran.
 */
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

export interface CiCheck {
  name: string;
  /** gh's grouping of `state`: pass, fail, pending, skipping or cancel. */
  bucket: string;
  state: string;
  link?: string;
}

export type CiStatus = "pass" | "fail" | "not_applicable" | "unknown";

export interface CiReport {
  status: CiStatus;
  target: string;
  checks: CiCheck[];
  /** Why the status is not simply the checks' result. */
  reason?: string;
}

export interface VerifyCiOptions {
  cwd: string;
  pr?: string;
  timeoutMs?: number;
  pollMs?: number;
  /**
   * CI can take a moment to register after a push. "No checks" is believed only after this long, and a
   * pass only when no further check has appeared for half of it.
   */
  graceMs?: number;
  signal?: AbortSignal;
  /** The GitHub CLI to run. */
  gh?: string;
}

function gh(bin: string, args: string[], cwd: string, signal?: AbortSignal): Promise<{ out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, signal, timeout: 60_000, maxBuffer: 4_000_000 }, (error, stdout, stderr) =>
      resolve({ out: stdout, err: stderr.trim() || (error?.message ?? "") }),
    );
  });
}

function parseChecks(out: string): CiCheck[] | undefined {
  try {
    const value: unknown = JSON.parse(out);
    return Array.isArray(value) ? (value as CiCheck[]) : undefined;
  } catch {
    return undefined;
  }
}

export async function verifyCi(opts: VerifyCiOptions): Promise<CiReport> {
  const target = opts.pr ?? "current branch";
  const started = Date.now();
  const deadline = started + (opts.timeoutMs ?? 30 * 60_000);
  const pollMs = opts.pollMs ?? 30_000;
  const graceMs = opts.graceMs ?? 120_000;
  let names = "";
  let namesSince = started;
  const report = (status: CiStatus, checks: CiCheck[], reason?: string): CiReport => ({
    status,
    target,
    checks,
    ...(reason ? { reason } : {}),
  });
  // A leading "-" would be read by gh as an option.
  if (opts.pr !== undefined && !/^(https:\/\/\S+|\w[\w./-]*)$/.test(opts.pr))
    return report("unknown", [], `invalid pr ${JSON.stringify(opts.pr)}`);

  for (;;) {
    const args = ["pr", "checks", ...(opts.pr ? [opts.pr] : []), "--json", "name,state,bucket,link"];
    const r = await gh(opts.gh ?? "gh", args, opts.cwd, opts.signal);
    if (opts.signal?.aborted) return report("unknown", [], "stopped before the checks finished");
    const checks = parseChecks(r.out);
    let waitingFor: string;
    if (checks && checks.length > 0) {
      const now = checks
        .map((c) => c.name)
        .sort()
        .join("\n");
      if (now !== names) namesSince = Date.now();
      names = now;
      if (checks.some((c) => c.bucket === "pending")) waitingFor = "checks are still pending";
      else if (!checks.every((c) => c.bucket === "pass" || c.bucket === "skipping")) return report("fail", checks);
      else if (Date.now() - namesSince < graceMs / 2) waitingFor = "more checks may still register";
      else if (checks.some((c) => c.bucket === "pass")) return report("pass", checks);
      else return report("not_applicable", checks, "every check was skipped");
    } else if (checks || /no checks reported/i.test(r.err)) {
      waitingFor = "the pull request has no CI checks";
      if (Date.now() - started >= graceMs) return report("not_applicable", [], waitingFor);
    } else if (/no pull requests? found/i.test(r.err)) {
      return report("not_applicable", [], "there is no pull request for this branch");
    } else {
      waitingFor = r.err.slice(0, 300) || "gh gave no answer";
      // A network blip is retried until the time is up; anything else (not a repository, no gh) is an answer.
      if (
        !/error connecting|timed? ?out|connection (reset|refused)|temporary failure|HTTP 5\d\d|rate limit/i.test(r.err)
      )
        return report("unknown", [], waitingFor);
    }
    if (Date.now() + pollMs > deadline)
      return report("unknown", checks ?? [], `${waitingFor} after ${Math.round((Date.now() - started) / 60_000)} min`);
    await sleep(pollMs, undefined, { signal: opts.signal }).catch(() => undefined);
    if (opts.signal?.aborted) return report("unknown", checks ?? [], "stopped before the checks finished");
  }
}

const VERDICT: Record<CiStatus, string> = {
  pass: "PASS",
  fail: "FAIL",
  not_applicable: "NOT APPLICABLE",
  unknown: "UNKNOWN",
};

export function formatCiReport(r: CiReport): string {
  const lines = [`verify_ci ${VERDICT[r.status]} (${r.target})${r.reason ? `: ${r.reason}` : ""}`];
  for (const c of r.checks) lines.push(`  ${c.bucket.padEnd(8)} ${c.name}${c.link ? `  ${c.link}` : ""}`);
  if (r.status === "fail")
    lines.push("Open each failing check's log, fix the cause in the code, push, and call verify_ci again.");
  if (r.status === "not_applicable")
    lines.push("Say in the report that no CI ran. If CI should run here, open the pull request first.");
  if (r.status === "unknown") lines.push("This is not a pass: say that the CI result is not known.");
  return lines.join("\n");
}
