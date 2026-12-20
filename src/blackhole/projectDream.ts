import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { safeGitSyncOut } from "../git/safeGit.ts";
import { ExclusiveFileLock } from "../platform/eventstore/fileLock.ts";
import { redactSecrets } from "../platform/redact.ts";

type Note = { key: string; value: string; at: number; corrected?: boolean };
const kinds = ["decision", "state", "thread", "fact"];
const start = "<!-- pi:project-memory -->";
const end = "<!-- /pi:project-memory -->";
export function dreamConfig(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("Expected dream configuration");
  const { files = ["MEMORY.md"], intervalMinutes = 60 } = input as Record<string, unknown>;
  if (
    !Array.isArray(files) ||
    !files.length ||
    files.length > 4 ||
    files.some((f) => typeof f !== "string" || !/^(?:MEMORY|DREAM_LOG)(?:-[a-z0-9-]{1,40})?\.md$/.test(f)) ||
    new Set(files).size !== files.length
  )
    throw Error("Invalid memory files");
  if (
    typeof intervalMinutes !== "number" ||
    !Number.isSafeInteger(intervalMinutes) ||
    intervalMinutes < 1 ||
    intervalMinutes > 43200
  )
    throw Error("Invalid interval");
  return { files: files as string[], intervalMinutes };
}
function record(line: string, index: number, partial: boolean): unknown {
  try {
    return JSON.parse(line);
  } catch {
    if (partial) return null;
    throw Error(`Invalid session record ${index}`);
  }
}
export function sessionNotes(log: string, root: string): Note[] {
  const [header, ...lines] = log.split("\n");
  if (!log.trim()) return [];
  const session = record(header ?? "", 1, !lines.length) as { type?: unknown; cwd?: unknown } | null;
  if (session?.type !== "session" || session.cwd !== root) return [];
  const notes: Note[] = [];
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    const event = record(line, i + 2, i === lines.length - 1) as {
      type?: unknown;
      message?: { role?: unknown; timestamp: number; content?: unknown };
    } | null;
    const m = event?.message;
    if (
      event?.type !== "message" ||
      m?.role !== "assistant" ||
      m.timestamp < 0 ||
      !Number.isSafeInteger(m.timestamp) ||
      !Array.isArray(m.content)
    )
      continue;
    for (const part of m.content) {
      if (part?.type !== "text" || typeof part.text !== "string") continue;
      for (const text of part.text.split("\n")) {
        const match = /^\s*(?:[-*] )?(decision|state|thread|fact)\[([\w.-]{1,64})\]:\s*(.{1,400})$/i.exec(text);
        if (match && redactSecrets(match[2]!) === match[2])
          notes.push({ key: `${match[1]}/${match[2]}`.toLowerCase(), value: match[3]!.trim(), at: m.timestamp });
      }
    }
  }
  return notes;
}
export function condense(original: string, notes: Note[]): string {
  const prefix = original.split(start);
  const suffix = original.split(end);
  if (prefix.length !== suffix.length || prefix.length > 2 || original.indexOf(end) < original.indexOf(start))
    throw Error("Ambiguous memory block");
  const byKey = new Map<string, Note>();
  if (prefix.length === 2) {
    for (const line of prefix[1]!.split(end)[0]!.trim().split("\n")) {
      const match = /^- ([\w./-]+) @(\d+)( \(superseded earlier note\))? (.*)$/.exec(line);
      if (!match) throw Error("Invalid generated memory entry");
      byKey.set(match[1]!, { key: match[1]!, at: Number(match[2]), corrected: !!match[3], value: match[4]! });
    }
  }
  for (const note of [...notes].sort((a, b) => a.at - b.at)) {
    const prior = byKey.get(note.key);
    if (note.at < 0 || (prior && prior.at >= note.at)) continue;
    const value = redactSecrets(note.value)
      .replace(/[<>\p{Cc}\p{Cf}]/gu, " ")
      .replace(/([\[\]\\`])/g, "\\$1")
      .trim();
    if (!value) continue;
    byKey.set(note.key, { ...note, value, corrected: prior?.corrected || (!!prior && prior.value !== value) });
  }
  if (!byKey.size) return original;
  const rows = Array.from(byKey.values())
    .sort((a, b) => b.at - a.at || a.key.localeCompare(b.key))
    .slice(0, 100);
  const rendered = rows
    .map((n) => `- ${n.key} @${n.at}${n.corrected ? " (superseded earlier note)" : ""} ${n.value}`)
    .join("\n");
  return `${
    prefix[0]! + (prefix.length === 1 && original && !original.endsWith("\n") ? "\n" : "") + start
  }\n${rendered}\n${end}${suffix[1] ?? "\n"}`;
}
function git(cwd: string, ...args: string[]) {
  return safeGitSyncOut(args, { cwd, trust: "strict" });
}
function read(path: string, limit: number) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > limit) throw Error("Expected bounded regular file");
  return readFileSync(path, "utf8");
}
// Only called for the newly created private worktree, before handing it to the reviewer.
export function guardDream(tree: string, files: string[]) {
  const common = resolve(tree, git(tree, "rev-parse", "--git-common-dir").trim(), "pi-dreams");
  if (!realpathSync(tree).startsWith(`${common}/`) || git(tree, "rev-parse", "--show-toplevel").trim() !== tree)
    throw Error("Expected private dream worktree");
  const paths = git(tree, "status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "--ignored", "-z")
    .split("\0")
    .filter(Boolean)
    .map((s) => s.slice(3));
  const other = paths.filter((p) => !files.includes(p));
  if (other.length) {
    const exclusions = files.map((f) => `:(exclude,literal)${f}`);
    git(tree, "restore", "--source=HEAD", "--staged", "--worktree", "--", ".", ...exclusions);
    git(tree, "clean", "-fdx", "--", ".", ...exclusions);
    throw Error(`Changes outside memory scope reverted: ${other.length}`);
  }
  return paths;
}
function collect(logs: string, root: string) {
  const notes: Note[] = [];
  let budget = 64 * 1024 * 1024;
  const sessions = readdirSync(logs, { withFileTypes: true })
    .filter((f) => f.isFile() && f.name.endsWith(".jsonl"))
    .map((f) => join(logs, f.name))
    .sort()
    .reverse()
    .slice(0, 128);
  for (const file of sessions) {
    if (lstatSync(file).size > budget) break;
    const log = read(file, budget);
    budget -= Buffer.byteLength(log);
    notes.push(...sessionNotes(log, root));
  }
  return notes;
}
type Result = { status: "pending" | "proposed" | "scheduled" | "unchanged"; worktree?: string };
export async function runDream(repo: string, logs: string, force = false): Promise<Result> {
  const root = realpathSync(repo);
  if (git(root, "rev-parse", "--show-toplevel").trim() !== root) throw Error("Run from project root");
  const { files, intervalMinutes } = dreamConfig(JSON.parse(read(join(root, ".pi/dream.json"), 8192)));
  const dir = resolve(
    root,
    git(root, "rev-parse", "--git-common-dir").trim(),
    "pi-dreams",
    createHash("sha256").update(root).digest("hex"),
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const state = join(dir, "state.json");
  const lock = await ExclusiveFileLock.acquire(state);
  try {
    const previous = existsSync(state) ? JSON.parse(read(state, 8192)) : null;
    if (!force && previous?.at + intervalMinutes * 60000 > Date.now()) return { status: "scheduled" };
    const head = git(root, "rev-parse", "HEAD").trim();
    const notes = collect(logs, root);
    const digest = createHash("sha256").update(JSON.stringify({ head, files, notes })).digest("hex");
    function save(worktree?: string) {
      const staged = `${state}.${randomUUID()}`;
      writeFileSync(staged, JSON.stringify({ at: Date.now(), digest, worktree }), { mode: 0o600 });
      renameSync(staged, state);
    }
    if (digest === previous?.digest && (!previous.worktree || existsSync(previous.worktree))) {
      save(previous.worktree);
      return { status: "unchanged", worktree: previous.worktree };
    }
    if (previous?.worktree && existsSync(previous.worktree)) return { status: "pending", worktree: previous.worktree };
    const tree = join(dir, randomUUID());
    git(root, "worktree", "add", "--detach", tree, head);
    let keep = false;
    try {
      for (const [index, name] of files.entries()) {
        const path = join(tree, name);
        const input = existsSync(path) ? read(path, 1024 * 1024) : "";
        const output = condense(
          input,
          notes.filter((n) => kinds.indexOf(n.key.split("/")[0]!) % files.length === index),
        );
        if (output !== input) {
          const temp = join(tree, randomUUID());
          writeFileSync(temp, output, { flag: "wx" });
          renameSync(temp, path);
        }
      }
      const paths = guardDream(tree, files);
      if (!paths.length) {
        save();
        return { status: "unchanged" };
      }
      git(tree, "add", "--", ...paths);
      guardDream(tree, files);
      save(tree);
      keep = true;
      return { status: "proposed", worktree: tree };
    } finally {
      if (!keep) git(root, "worktree", "remove", "--force", tree);
    }
  } finally {
    lock.release();
  }
}
