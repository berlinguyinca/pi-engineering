/**
 * verify_stubs: find code that declares itself a stand-in, in a local tree or in the tree a
 * service actually runs from (over ssh). The deployed tree matters: in the session this came
 * from, the repository was clean and the stubs existed only on the server.
 *
 * A grep on the target finds candidate lines, so the remote side needs nothing installed;
 * standin.ts decides about each. A scan that could not read everything fails: it never reports
 * a clean result for something it did not look at.
 */
import { spawn } from "node:child_process";
import { ALLOW_STUB_TEXT, CODE_EXTENSIONS, isTestPath, stubMarker } from "./standin.ts";

export interface StubHit {
  file: string;
  line: number;
  text: string;
}

export interface StubReport {
  ok: boolean;
  where: string;
  hits: StubHit[];
  error?: string;
}

const CANDIDATE = "stub|mock|fake|dummy|for now|temporar|as kept";
const MAX_CANDIDATES = 20_000;
const INCLUDES = CODE_EXTENSIONS.map((e) => `--include='*.${e}'`).join(" ");
/** Installed or generated code; tests are left out by `isTestPath`. */
const SKIPPED = ["node_modules", ".git", ".venv", "venv", "vendor", "dist", "build", "site-packages", "__pycache__"];
const EXCLUDES = SKIPPED.map((d) => `--exclude-dir='${d}'`).join(" ");
const PRUNE = SKIPPED.map((d) => `-name '${d}'`).join(" -o ");
/** Between the files that carry the allow marker and the candidate lines. */
const SEPARATOR = "--pi-delivery-candidates--";

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * grep exits 1 for "no match" and 2 or more when it could not read something. `grep -r` follows only
 * the links it is given, so links that lead out of the tree are named after ".".
 */
function grepScript(dir: string): string {
  return `cd -- ${shellQuote(dir)} || exit 3
root=$(pwd -P); set -f; IFS='
'
links=$(find . \\( ${PRUNE} \\) -prune -o -type l -print)
set -- .
for link in $links; do
  to=$(readlink -f "$link") && [ -e "$to" ] || continue
  case "$to/" in "$root"/*) ;; *) set -- "$@" "$link" ;; esac
done
[ -n "$(grep -rlI ${INCLUDES} ${EXCLUDES} -e '' "$@" | head -n 1)" ] || { echo 'no source files there' >&2; exit 5; }
grep -rlIF ${INCLUDES} ${EXCLUDES} -e '${ALLOW_STUB_TEXT}' "$@"; [ $? -le 1 ] || exit 4
echo '${SEPARATOR}'
grep -rnIiE ${INCLUDES} ${EXCLUDES} -e '${CANDIDATE}' "$@"; [ $? -le 1 ] || exit 4
exit 0
`;
}

function run(cmd: string, args: string[], stdin: string, signal: AbortSignal) {
  return new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], signal, killSignal: "SIGKILL" });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => {
      if (err.length < 4096) err += d;
    });
    child.stdin.on("error", () => undefined); // the process ended before it read the script
    child.on("error", (e) => resolve({ code: 127, out: "", err: signal.aborted ? stopReason(signal) : e.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, out: Buffer.concat(out).toString("utf8"), err }));
    child.stdin.end(stdin);
  });
}

export function stopReason(signal: AbortSignal): string {
  return signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
    ? "stopped: the time limit was reached"
    : "stopped: cancelled";
}

export async function scanStubs(opts: {
  path: string;
  host?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<StubReport> {
  const where = opts.host ? `${opts.host}:${opts.path}` : opts.path;
  const failed = (error: string): StubReport => ({ ok: false, where, hits: [], error });
  // A leading "-" would be read by ssh as an option (-oProxyCommand=... runs a local command).
  if (opts.host !== undefined && !/^[A-Za-z0-9_.@][A-Za-z0-9_.@-]*$/.test(opts.host))
    return failed(`invalid host ${JSON.stringify(opts.host)}`);
  const signal = AbortSignal.any([
    AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    ...(opts.signal ? [opts.signal] : []),
  ]);
  const script = grepScript(opts.path);
  const r = opts.host
    ? await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", opts.host, "sh -s"], script, signal)
    : await run("sh", ["-s"], script, signal);
  if (r.code !== 0) return failed((r.err || `exit ${r.code}`).trim().slice(0, 300));

  const [marked = "", candidates = ""] = r.out.split(`${SEPARATOR}\n`);
  const lines = candidates.split("\n");
  if (lines.length > MAX_CANDIDATES) return failed("too many candidate lines; scan a smaller directory");
  const allowed = new Set(marked.split("\n"));
  const hits: StubHit[] = [];
  for (const raw of lines) {
    const [, file, line, text] = /^(.+?):(\d+):(.*)$/.exec(raw) ?? [];
    if (!file || !line || text === undefined || allowed.has(file)) continue;
    const path = file.replace(/^\.\//, "");
    if (isTestPath(path) || stubMarker(text) === null) continue;
    hits.push({ file: path, line: Number(line), text: text.trim().slice(0, 160) });
  }
  return { ok: hits.length === 0, where, hits };
}

export function formatStubReport(r: StubReport): string {
  if (r.error) return `verify_stubs FAILED to scan ${r.where}: ${r.error}`;
  if (r.ok) return `verify_stubs PASS: no stand-in code under ${r.where}`;
  return [
    `verify_stubs FAIL: ${r.hits.length} stand-in line(s) under ${r.where}. Replace them with the real implementation:`,
    ...r.hits.slice(0, 30).map((h, i) => `${i + 1}. ${h.file}:${h.line}: ${h.text}`),
    `A file that only describes stand-ins can carry the comment "${ALLOW_STUB_TEXT}".`,
  ].join("\n");
}
