/**
 * `/herdr update`: a THIN front end for the herdr-engineering CLI `herdr-eng update`, which updates every herdr
 * fabric system (this machine plus every enabled `herdr machine list` machine) without killing running sessions.
 *
 *   /herdr update [--check] [--os] [--host <host>]...
 *
 * The CLI is run with an argv array (never a shell) and always with `--json`: it prints exactly one JSON object on
 * stdout and exits 0 when `ok` is true, 1 otherwise. Its stderr is human progress text, streamed to the status line
 * while it runs. Everything the CLI prints is untrusted text: control characters and escape sequences are stripped
 * before display. The binary is `HERDR_ENG_BIN` when set, else the fleet install (`~/.venvs/herdr-engineering/bin/
 * herdr-eng`, the release every fabric update refreshes), else `herdr-eng` on PATH (which may be a developer checkout).
 */
import { spawn } from "node:child_process";
import { constants, accessSync } from "node:fs";
import { join } from "node:path";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { toAutocompleteItems } from "../host/completions.ts";
import { cleanForTerminal } from "./roomClient.ts";

export const HERDR_USAGE = "usage: /herdr update [--check] [--os] [--host <host>]...";
export const HERDR_UPDATE_FLAGS = ["--check", "--os", "--host"] as const;
/** ansible over SSH across the fabric: minutes, not seconds. */
export const HERDR_UPDATE_TIMEOUT_MS = 30 * 60_000;
export const HERDR_STATUS_KEY = "herdr-update";
export const HERDR_HOST_STATUSES = [
  "updated",
  "staged",
  "deferred",
  "unreachable",
  "failed",
  "unchanged",
  "planned",
] as const;

const MAX_STDOUT = 4 * 1024 * 1024;
const STDERR_HEAD_LINES = 8;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,252}$/;

export type HerdrUpdateArgs = { ok: true; check: boolean; os: boolean; hosts: string[] } | { ok: false; error: string };

/** Parse `/herdr update` flags. Tokenised; values validated; unknown flags rejected (like `/pie update`). */
export function parseHerdrUpdateArgs(argv: string[]): HerdrUpdateArgs {
  let check = false;
  let os = false;
  const hosts: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--check") check = true;
    else if (a === "--os") os = true;
    else if (a === "--host") {
      const v = argv[++i];
      if (!v || !HOST_RE.test(v)) return { ok: false, error: "--host needs a host name" };
      if (!hosts.includes(v)) hosts.push(v);
    } else return { ok: false, error: `unknown option ${a}` };
  }
  return { ok: true, check, os, hosts };
}

/** The exact argv handed to `herdr-eng`. `--json` is always last. */
export function herdrUpdateArgv(args: { check: boolean; os: boolean; hosts: string[] }): string[] {
  return [
    "update",
    ...(args.check ? ["--check"] : []),
    ...(args.os ? ["--os"] : []),
    ...args.hosts.flatMap((h) => ["--host", h]),
    "--json",
  ];
}

export interface HerdrHostResult {
  host: string;
  status: string;
  restart_pending: boolean;
  herdr_restart_pending: boolean;
  detail: string;
}

export interface HerdrUpdateResult {
  ok: boolean;
  check: boolean;
  revision: string | null;
  error: string | null;
  hosts: HerdrHostResult[];
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Read the CLI's one JSON object. Null when stdout is not that object (no `ok` boolean or no `hosts` array). A stray
 * line before the object is tolerated by falling back to the last non-empty line.
 */
export function parseHerdrUpdateResult(stdout: string): HerdrUpdateResult | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
  const raw = parseObject(trimmed) ?? parseObject(lines[lines.length - 1] ?? "");
  if (!raw || typeof raw.ok !== "boolean" || !Array.isArray(raw.hosts)) return null;
  const hosts: HerdrHostResult[] = [];
  for (const h of raw.hosts) {
    if (!h || typeof h !== "object") continue;
    const r = h as Record<string, unknown>;
    hosts.push({
      host: typeof r.host === "string" ? r.host : "?",
      status: typeof r.status === "string" ? r.status : "?",
      restart_pending: r.restart_pending === true,
      herdr_restart_pending: r.herdr_restart_pending === true,
      detail: typeof r.detail === "string" ? r.detail : "",
    });
  }
  return {
    ok: raw.ok,
    check: raw.check === true,
    revision: typeof raw.revision === "string" ? raw.revision : null,
    error: typeof raw.error === "string" && raw.error ? raw.error : null,
    hosts,
  };
}

/**
 * Which herdr-eng runs the update: `HERDR_ENG_BIN`, else the fleet install that every fabric update refreshes
 * (`$HOME/.venvs/herdr-engineering/bin/herdr-eng`), else `herdr-eng` on PATH. PATH comes last because on a developer
 * machine it is often a checkout's own virtualenv, on whatever branch that checkout is.
 */
export function resolveHerdrEng(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.HERDR_ENG_BIN?.trim();
  if (explicit) return explicit;
  const home = env.HOME?.trim();
  if (home) {
    const fleet = join(home, ".venvs", "herdr-engineering", "bin", "herdr-eng");
    try {
      accessSync(fleet, constants.X_OK);
      return fleet;
    } catch {
      // no fleet install here
    }
  }
  return "herdr-eng";
}

export type HerdrCommandResult = { text: string; level: "info" | "warning" | "error" };

function pendingMarks(h: HerdrHostResult): string {
  const marks = [h.restart_pending ? "restart" : "", h.herdr_restart_pending ? "herdr" : ""].filter(Boolean);
  return marks.length ? marks.join("+") : "-";
}

/** One notification: header (revision, mode), a compact per-host table, the error if any. */
export function formatHerdrUpdateResult(
  result: HerdrUpdateResult,
  exitCode: number | null = null,
  signal: NodeJS.Signals | null = null,
): HerdrCommandResult {
  const ok = result.ok && signal === null && (exitCode === null || exitCode === 0);
  const rev = result.revision ? cleanForTerminal(result.revision, 40) : "";
  const revision = /^[0-9a-f]{40}$/i.test(rev) ? rev.slice(0, 12) : rev || "unknown";
  const head = result.check
    ? `herdr update --check: ${ok ? "ok" : "NOT ok"} · revision ${revision} · check mode, nothing was changed`
    : `herdr update: ${ok ? "ok" : "NOT ok"} · revision ${revision}`;
  const lines = [head];
  if (result.hosts.length) {
    const rows = result.hosts.map((h) => [
      cleanForTerminal(h.host, 40),
      cleanForTerminal(h.status, 16),
      pendingMarks(h),
      cleanForTerminal(h.detail, 120),
    ]);
    const header = ["host", "status", "pending", "detail"];
    const width = [0, 1, 2].map((i) => Math.max(header[i]!.length, ...rows.map((r) => r[i]!.length)));
    const fmt = (r: string[]) =>
      [r[0]!.padEnd(width[0]!), r[1]!.padEnd(width[1]!), r[2]!.padEnd(width[2]!), r[3]!].join("  ").trimEnd();
    lines.push(fmt(header), ...rows.map(fmt));
    if (result.hosts.some((h) => h.restart_pending || h.herdr_restart_pending))
      lines.push("pending: restart = host restart pending, herdr = herdr restart pending");
  } else lines.push("no hosts reported");
  if (result.error) lines.push(`error: ${cleanForTerminal(result.error, 400)}`);
  // The contract ties exit 0 to ok:true; say so when the two disagree (the table is still shown).
  if (exitCode !== null && (exitCode === 0) !== result.ok)
    lines.push(`herdr-eng exited ${exitCode}, which contradicts its JSON (ok: ${result.ok}); treated as not ok`);
  if (signal) lines.push(`herdr-eng was killed by ${signal}`);
  return { text: lines.join("\n"), level: ok ? "info" : "warning" };
}

/**
 * `/herdr` argument completions as Pi items (never bare strings, issue #254). Pi replaces the WHOLE argument text with
 * the chosen value, so every value is the full line: `update`, then `update --check` and so on.
 */
export function herdrCompletions(prefix: string): AutocompleteItem[] | null {
  const raw = prefix ?? "";
  const lead = raw.slice(0, raw.length - raw.trimStart().length); // kept: Pi matches values against the raw prefix
  const text = raw.trimStart();
  const words = text.split(/\s+/);
  if (words.length <= 1) return toAutocompleteItems(["update"].filter((v) => v.startsWith(text)).map((v) => lead + v));
  if (words[0] !== "update") return null;
  const last = words[words.length - 1] ?? "";
  if (words[words.length - 2] === "--host") return null; // a host name goes here
  const before = text.slice(0, text.length - last.length);
  const used = new Set(words.slice(1, -1));
  const flags = HERDR_UPDATE_FLAGS.filter((f) => f.startsWith(last) && (f === "--host" || !used.has(f)));
  return toAutocompleteItems(flags.map((f) => `${lead}${before}${f}`));
}

export interface HerdrCommandDeps {
  /** The herdr-eng executable; default {@link resolveHerdrEng}. */
  bin?: string;
  env?: NodeJS.ProcessEnv;
  /** Called with each progress line (sanitized) while the CLI runs. */
  onStatus?: (line: string) => void;
  timeoutMs?: number;
}

interface RunOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderrHead: string[];
  spawnError: NodeJS.ErrnoException | null;
  timedOut: boolean;
}

function runCli(bin: string, argv: string[], deps: HerdrCommandDeps): Promise<RunOutcome> {
  return new Promise((resolve) => {
    const timeoutMs = deps.timeoutMs ?? HERDR_UPDATE_TIMEOUT_MS;
    let stdout = "";
    let pending = "";
    const stderrHead: string[] = [];
    let spawnError: NodeJS.ErrnoException | null = null;
    let timedOut = false;
    const status = (raw: string) => {
      const line = cleanForTerminal(raw, 200);
      if (!line) return;
      if (stderrHead.length < STDERR_HEAD_LINES) stderrHead.push(line);
      try {
        deps.onStatus?.(line);
      } catch {
        // A stale ctx cannot show a status; the final notification still says it.
      }
    };
    // Its own process group: herdr-eng starts ansible-playbook and ssh, which inherit stdout/stderr. On a timeout the
    // whole group is stopped, and the result settles on 'exit' plus a short grace, so a grandchild still holding a
    // pipe can never leave /herdr hanging with its status line up. Pi is the only reader of the CLI's output: if Pi exits
    // mid-run the update can be cut off (broken pipe). That leaves nothing broken: herdr-eng update is idempotent and
    // a later run finishes a partly staged host (the play's pending-restart marker); run it again.
    const child = spawn(bin, argv, {
      env: deps.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: true,
    });
    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };
    let settled = false;
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardKill) {
        // Cancel the pending group SIGKILL only once the whole group is gone, so it can never hit a reused group id;
        // while any member lives it still needs that SIGKILL.
        try {
          if (child.pid) process.kill(-child.pid, 0);
        } catch {
          clearTimeout(hardKill);
        }
      }
      if (pending) status(pending);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code, signal, stdout, stderrHead, spawnError, timedOut });
    };
    let hardKill: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      hardKill = setTimeout(() => killGroup("SIGKILL"), 5_000);
      hardKill.unref();
    }, timeoutMs);
    timer.unref();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < MAX_STDOUT) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      pending += chunk;
      const parts = pending.split(/\r?\n|\r/);
      pending = parts.pop() ?? "";
      for (const p of parts) status(p);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      spawnError = error;
      if (!child.pid) settle(null, null); // never started: no 'exit' will come
    });
    child.on("close", (code, signal) => settle(code, signal));
    child.on("exit", (code, signal) => {
      // 'close' waits for every pipe; a leftover grandchild may hold one. Give the pipes a moment to drain, then settle.
      setTimeout(() => settle(code, signal), 2_000).unref();
    });
  });
}

function stderrTail(lines: string[]): string {
  return lines.length ? `\nstderr:\n${lines.map((l) => `  ${l}`).join("\n")}` : "";
}

/** `herdr-eng update ... --json`: the formatted result, or an error that says what happened. Never throws. */
export async function runHerdrUpdate(
  args: { check: boolean; os: boolean; hosts: string[] },
  deps: HerdrCommandDeps = {},
): Promise<HerdrCommandResult> {
  const env = deps.env ?? process.env;
  const bin = deps.bin ?? resolveHerdrEng(env);
  const out = await runCli(bin, herdrUpdateArgv(args), { ...deps, env });
  if (out.spawnError) {
    const why =
      out.spawnError.code === "ENOENT"
        ? `${bin} not found (install herdr-engineering, or set HERDR_ENG_BIN to the herdr-eng executable)`
        : out.spawnError.code === "EACCES"
          ? `${bin} is not executable`
          : `could not start ${bin}: ${cleanForTerminal(out.spawnError.message, 200)}`;
    return { level: "error", text: `/herdr update: ${why}` };
  }
  if (out.timedOut)
    return {
      level: "error",
      text: `/herdr update: herdr-eng did not finish within ${Math.round((deps.timeoutMs ?? HERDR_UPDATE_TIMEOUT_MS) / 60_000)} min and was stopped${stderrTail(out.stderrHead)}`,
    };
  const result = parseHerdrUpdateResult(out.stdout);
  if (!result) {
    const exit = out.signal ? `killed by ${out.signal}` : `exit ${out.code}`;
    const sample = cleanForTerminal(out.stdout, 120);
    return {
      level: "error",
      text: `/herdr update: herdr-eng (${exit}) did not print a JSON result${sample ? ` (stdout: ${sample})` : " (stdout empty)"}${stderrTail(out.stderrHead)}`,
    };
  }
  return formatHerdrUpdateResult(result, out.code, out.signal);
}

/** Run one `/herdr` command line. Never throws. Unknown flags are refused before anything runs. */
export async function runHerdrCommand(args: string, deps: HerdrCommandDeps = {}): Promise<HerdrCommandResult> {
  const [sub = "", ...rest] = String(args ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!sub || sub === "help" || sub === "--help") return { level: "info", text: HERDR_USAGE };
  if (sub !== "update")
    return { level: "warning", text: `unknown subcommand ${cleanForTerminal(sub, 40)}\n${HERDR_USAGE}` };
  const parsed = parseHerdrUpdateArgs(rest);
  if (!parsed.ok) return { level: "warning", text: `${parsed.error}\n${HERDR_USAGE}` };
  deps.onStatus?.(parsed.check ? "checking the fabric…" : "starting…");
  return runHerdrUpdate(parsed, deps);
}

type StatusUi = { setStatus?: (key: string, text: string | undefined) => void } | undefined;

/** Status-line reporter for a running `/herdr update` (mirrors `updateProgressReporter`). */
export function herdrStatusReporter(ui: StatusUi): (line: string) => void {
  return (line: string) => {
    try {
      ui?.setStatus?.(HERDR_STATUS_KEY, `herdr update · ${line}`);
    } catch {
      // A stale ctx cannot show a status; the final notification still says it.
    }
  };
}

/** Take the status line back once a run is over (mirrors `clearUpdateStatus`). */
export function clearHerdrStatus(ui: StatusUi): void {
  try {
    ui?.setStatus?.(HERDR_STATUS_KEY, undefined);
  } catch {
    // A stale ctx cannot clear a status.
  }
}
