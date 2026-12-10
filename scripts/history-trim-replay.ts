#!/usr/bin/env node
/**
 * Replay pi session files through history trimming and report, per request, the chars the
 * model would be sent before and after trimming. Read-only: never writes the session files.
 *
 *   node scripts/history-trim-replay.ts [--verbose] [--step-chars N] [file-or-dir ...]
 *
 * Default input: ~/.pi/agent/sessions. "Request" = one assistant message; its context is the
 * active branch before it (latest compaction applied, `context_edit` entries applied).
 * Chars are the serialized message content plus the leading system message. Estimated tokens
 * use 3.9 chars/token. A "boundary step" is a request whose elision boundary differs from the
 * previous request's (each is one prefix-cache break); a compaction restarts the count.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { trimHistory } from "../src/context/historyTrim.ts";
import { resolveHistoryTrimConfig } from "../src/context/historyTrimConfig.ts";

type Entry = Record<string, any>;
const CHARS_PER_TOKEN = 3.9;

function files(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path)
    .flatMap((n) => files(join(path, n)))
    .filter((f) => f.endsWith(".jsonl"));
}

/** Messages pi would assemble for the branch ending at `leaf` (compaction + context_edit applied). */
function branchMessages(byId: Map<string, Entry>, leaf: Entry): any[] {
  const path: Entry[] = [];
  for (let e: Entry | undefined = leaf; e; e = e.parentId ? byId.get(e.parentId) : undefined) path.unshift(e);
  const edits = new Map<string, Entry>();
  for (const e of path) if (e.type === "context_edit") edits.set(e.targetId, e);
  const compaction = [...path].reverse().find((e) => e.type === "compaction");
  const out: any[] = [];
  const emit = (e: Entry) => {
    const edit = edits.get(e.id);
    if (e.type === "message") {
      if (!edit) out.push(e.message);
      else if (edit.replacement !== null)
        out.push({ ...e.message, content: [{ type: "text", text: String(edit.replacement) }] });
    } else if (e.type === "custom_message") out.push({ role: "custom", content: e.content });
    else if (e.type === "branch_summary") out.push({ role: "branchSummary", summary: e.summary });
  };
  if (compaction) {
    out.push({ role: "compactionSummary", summary: compaction.summary });
    const kept = path.findIndex((e) => e.id === compaction.firstKeptEntryId);
    const from = kept >= 0 ? kept : path.indexOf(compaction);
    for (let i = from; i < path.length; i++) if (path[i] !== compaction) emit(path[i] as Entry);
  } else for (const e of path) emit(e);
  return out;
}

const chars = (m: any): number => {
  if (typeof m?.summary === "string") return m.summary.length;
  if (typeof m?.content === "string") return m.content.length;
  let n = 0;
  for (const b of m?.content ?? [])
    n +=
      b.type === "text"
        ? b.text.length
        : b.type === "toolCall"
          ? JSON.stringify(b.arguments).length + b.name.length
          : 0;
  return n;
};
const tok = (c: number) => Math.round(c / CHARS_PER_TOKEN);

const args = process.argv.slice(2);
const verbose = args.includes("--verbose");
const si = args.indexOf("--step-chars");
const config = resolveHistoryTrimConfig({
  ...process.env,
  ...(si >= 0 ? { PI_HISTORY_TRIM_STEP_CHARS: args[si + 1] } : {}),
});
const inputs = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--step-chars");
const roots = inputs.length ? inputs : [join(homedir(), ".pi", "agent", "sessions")];
console.log(`config: ${JSON.stringify(config)}`);

let gBefore = 0;
let gAfter = 0;
let gReq = 0;
let gSteps = 0;
let gSessions = 0;
for (const file of roots.flatMap(files).sort()) {
  const entries: Entry[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    try {
      if (line.trim()) entries.push(JSON.parse(line));
    } catch {}
  }
  const byId = new Map(entries.filter((e) => e.id).map((e) => [e.id as string, e]));
  const system = entries.find((e) => e.message?.role === "system")?.message;
  const sysChars = system ? JSON.stringify(system).length : 0;
  let before = 0;
  let after = 0;
  let requests = 0;
  let steps = 0;
  let prevBoundary = 0;
  let prevLen = 0;
  for (const e of entries) {
    if (e.message?.role !== "assistant" || !e.parentId) continue;
    const ctx = branchMessages(byId, byId.get(e.parentId) as Entry).filter((m) => m.role !== "system");
    const r = trimHistory(ctx, config);
    const b = ctx.reduce((n, m) => n + chars(m), 0) + sysChars;
    // A shrinking message list means compaction/branching restarted the prefix.
    if (ctx.length < prevLen) prevBoundary = 0;
    if (r.boundary !== prevBoundary) steps++;
    prevBoundary = r.boundary;
    prevLen = ctx.length;
    before += b;
    after += b - r.savedChars;
    requests++;
    if (verbose)
      console.log(
        `  req ${requests}\tmsgs=${ctx.length}\tbefore=${b}\tafter=${b - r.savedChars}\tboundary=${r.boundary}`,
      );
  }
  gSessions++;
  gBefore += before;
  gAfter += after;
  gReq += requests;
  gSteps += steps;
  console.log(
    `${file.split("/").slice(-2).join("/")}\n  requests=${requests} chars before=${before} after=${after} saved=${before - after} (${before ? (((before - after) / before) * 100).toFixed(1) : 0}%) est tokens saved=${tok(before - after)} boundary steps=${steps}`,
  );
}
console.log(
  `TOTAL sessions=${gSessions} requests=${gReq} chars before=${gBefore} after=${gAfter} saved=${gBefore - gAfter} (${gBefore ? (((gBefore - gAfter) / gBefore) * 100).toFixed(1) : 0}%) est input tokens before=${tok(gBefore)} after=${tok(gAfter)} saved=${tok(gBefore - gAfter)} boundary steps=${gSteps}`,
);
