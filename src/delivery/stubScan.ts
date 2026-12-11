/**
 * verify_stubs: find code that declares itself a stand-in, in a local tree or in the
 * tree a service actually runs from (over ssh). The deployed tree matters: in the
 * specdenoise session the repository was clean and the stubs existed only on the server.
 *
 * Uses the same self-description patterns as the DG-STUB guard (guards.ts), applied by
 * a POSIX grep so the remote side needs nothing installed.
 */
import { spawn } from "node:child_process";
import { stubMarker } from "./guards.ts";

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

/** Broad candidate filter for grep; every candidate is confirmed by `stubMarker`. */
const CANDIDATE = "stub|mock|fake|dummy|for now|temporar|as kept";
const INCLUDES = ["py", "ts", "tsx", "js", "mjs", "go", "rs", "scala", "java", "kt", "rb", "vue", "svelte"]
  .map((e) => `--include='*.${e}'`)
  .join(" ");
const EXCLUDES = [
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "vendor",
  "tests",
  "test",
  "__tests__",
  "e2e",
  "fixtures",
  "dist",
  "build",
  "site-packages",
  "__pycache__",
]
  .map((d) => `--exclude-dir='${d}'`)
  .join(" ");

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function grepScript(dir: string): string {
  // A missing or mistyped path must fail, not report a clean scan of nothing.
  return `test -d ${shellQuote(dir)} || { echo "verify_stubs: no such directory: "${shellQuote(dir)} >&2; exit 3; }\ngrep -rInE -i ${shellQuote(CANDIDATE)} ${INCLUDES} ${EXCLUDES} -- ${shellQuote(dir)} 2>/dev/null | grep -vE '(_test\\.go|\\.test\\.|\\.spec\\.|/test_[^/]*\\.py|conftest\\.py):' | head -2000; exit 0\n`;
}

function run(
  cmd: string,
  args: string[],
  stdin: string,
  timeoutMs: number,
): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: 127, out, err: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out, err });
    });
    child.stdin.end(stdin);
  });
}

export function parseHits(output: string): StubHit[] {
  const hits: StubHit[] = [];
  for (const raw of output.split("\n")) {
    const m = /^(.+?):(\d+):(.*)$/.exec(raw);
    const [, file, line, text] = m ?? [];
    if (!file || !line || text === undefined || stubMarker(text) === null) continue;
    hits.push({ file, line: Number(line), text: text.trim().slice(0, 160) });
  }
  return hits;
}

export async function scanStubs(opts: { path: string; host?: string; timeoutMs?: number }): Promise<StubReport> {
  // A leading "-" would be read by ssh as an option (-oProxyCommand=... runs a local command).
  if ((opts.host !== undefined && !/^[A-Za-z0-9_.@-]+$/.test(opts.host)) || opts.host?.startsWith("-"))
    return {
      ok: false,
      where: `${opts.host}:${opts.path}`,
      hits: [],
      error: `invalid host ${JSON.stringify(opts.host)}`,
    };
  const where = opts.host ? `${opts.host}:${opts.path}` : opts.path;
  const script = grepScript(opts.path);
  const r = opts.host
    ? await run(
        "ssh",
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", opts.host, "sh -s"],
        script,
        opts.timeoutMs ?? 60_000,
      )
    : await run("sh", ["-s"], script, opts.timeoutMs ?? 60_000);
  if (r.code !== 0) return { ok: false, where, hits: [], error: (r.err || `exit ${r.code}`).trim().slice(0, 300) };
  const hits = parseHits(r.out);
  return { ok: hits.length === 0, where, hits };
}

export function formatStubReport(r: StubReport): string {
  if (r.error) return `verify_stubs FAILED to scan ${r.where}: ${r.error}`;
  if (r.ok) return `verify_stubs PASS: no stand-in code under ${r.where}`;
  const lines = [
    `verify_stubs FAIL: ${r.hits.length} stand-in line(s) under ${r.where} — replace with the real implementation:`,
  ];
  r.hits.slice(0, 30).forEach((h, i) => lines.push(`${i + 1}. ${h.file}:${h.line}: ${h.text}`));
  return lines.join("\n");
}
