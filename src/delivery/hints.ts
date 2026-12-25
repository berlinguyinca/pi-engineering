/**
 * Delivery hints: a short "why, and what to do instead" appended to the result of a call that
 * usually ends in a fake delivery. The call always runs; nothing is blocked or changed.
 *
 * Every rule comes from one real session. There the agent wrote stub modules on the production
 * host, dropped a dependency to get past a Python mismatch, patched the deployed tree with
 * `sed -i` and `git stash`, made up a git identity, and wrote five "COMPLETE" report files.
 *
 * Commands are read with the shell parser of src/taskDiscipline, also inside `ssh host '...'` and
 * `bash -c '...'`, so quoted text and search patterns never count. A command that does not parse
 * with certainty gets no hint. PI_DELIVERY_HINTS=0 turns all of it off.
 */
import { posix } from "node:path";
import { parseShell } from "../taskDiscipline/shell.ts";
import { inSubstitution, shownFrom } from "./exitCode.ts";
import { CODE_EXTENSIONS, isTestPath, stubMarker } from "./standin.ts";

export type HintRule = "stub" | "deployed-edit" | "dependency" | "identity" | "report-file";

export interface Finding {
  rule: HintRule;
  /** The file or setting concerned. */
  target: string;
  /** Set when the call wrote on another machine. */
  host?: string;
}

const HINTS: Record<HintRule, string> = {
  stub: "This is a stand-in in shipped code, so the service would run on fake behaviour. Use the real implementation: if a dependency does not install, fix the environment (e.g. `uv python install 3.12`). If that is impossible, report it as a blocker. `verify_stubs` checks for leftovers.",
  "deployed-edit":
    "This changes a deployed tree by hand, so what runs is no longer what is in git. Make the change in the repository, merge it, deploy that commit, and check it with `verify_deploy` (expect_commit).",
  dependency:
    "This drops a declared dependency, and whatever needs it will break. If it does not install, the runtime is usually the problem: install a matching one (e.g. `uv python install 3.12`) and keep the dependency.",
  identity:
    "This sets a git identity for every later commit here. Use the identity the repository already has, or set one for a single commit with `git -c user.name=... -c user.email=... commit`, and undo this setting.",
  "report-file":
    "Status report files clutter the repository and go stale. Put the report in your final message or the pull request instead, and remove this file.",
};

const CODE_FILE = new RegExp(`\\.(${CODE_EXTENSIONS.join("|")})$`, "i");
const MANIFEST = /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|package\.json)$/;
/** Where services are installed. A checkout in someone's home directory is ordinary remote work. */
const DEPLOYED = /^\/(opt|srv|var\/www|usr\/local|usr\/share)\//;
const TEMPORARY = /^\/(tmp|private\/tmp|var\/tmp|dev)(\/|$)/;

const REPORT_FILE =
  /(^|\/)(([A-Z0-9_-]*_)?(DELIVERY|COMPLETION|IMPLEMENTATION|DEPLOY(MENT)?|FINAL|CURRENT|TEST|PROGRESS|STATUS)_(SUMMARY|REPORT|STATUS|READY|COMPLETE)(_[A-Z0-9_-]*)?|FULLY_[A-Z]+|DEPLOYED|DONE|COMPLETED|[A-Z0-9]+_IMPLEMENTATION|[A-Z0-9_]*_FIX(ES)?_(SUMMARY|APPLIED|DONE))\.md$/;
const DOC_DIR = /(^|\/)(docs?|analysis|reports?|notes|specs?)\//i;

export interface ShellCall {
  name: string;
  args: string[];
  /** Files its output goes to. */
  writes: string[];
  stdin?: string;
  /** Directory of the last literal `cd` before it. */
  cwd?: string;
  host?: string;
  /** Exit 0 of the whole line means that this command passed. */
  exitShown: boolean;
}

const ENV_VALUE_OPTION = /^-[uC]$/;
const SUDO_VALUE_OPTION = /^-[A-Za-z]*[ugCDhpRrTt]$/;
/** ssh options that take their value as the next word (ssh(1)). */
const SSH_VALUE_OPTION = /^-[A-Za-z]*[BbcDEeFIiJLlmOopQRSWw]$/;

/** Index of the first word that is not an option or an option's value. */
function firstOperand(words: string[], from: number, takesValue: RegExp): number {
  let i = from;
  while (words[i]?.startsWith("-")) i += takesValue.test(words[i] ?? "") ? 2 : 1;
  return i;
}

/** Every command a line runs, including those run over ssh, by a nested shell or under sudo. */
export function shellCalls(line: string, host?: string, depth = 0): ShellCall[] {
  const parsed = parseShell(line);
  if (parsed.issues.length > 0 || depth > 4) return [];
  const calls: ShellCall[] = [];
  let cwd: string | undefined;
  const from = shownFrom(line, parsed.commands.length);
  for (const [i, { argv, redirects, stdin }] of parsed.commands.entries()) {
    let words = argv;
    for (;;) {
      if (words[0] === "sudo") words = words.slice(firstOperand(words, 1, SUDO_VALUE_OPTION));
      else if (words[0] === "env") words = words.slice(firstOperand(words, 1, ENV_VALUE_OPTION));
      else if (/^(command|exec|nohup|time)$/.test(words[0] ?? "")) words = words.slice(1);
      else if (/^[A-Za-z_]\w*=/.test(words[0] ?? "")) words = words.slice(1);
      else break;
    }
    const name = posix.basename(words[0] ?? "");
    const args = words.slice(1);
    const exitShown = i >= from && !(name && inSubstitution(line, name));
    const nested = (inner: string, on: string | undefined) =>
      shellCalls(inner, on, depth + 1).map((c) => ({ ...c, exitShown: c.exitShown && exitShown }));
    if (name === "ssh") {
      const at = firstOperand(args, 0, SSH_VALUE_OPTION);
      calls.push(...nested(args.slice(at + 1).join(" ") || (stdin ?? ""), args[at] ?? ""));
    } else if (/^(ba|z|da)?sh$/.test(name) && /^-[a-z]*c$/.test(args[0] ?? "")) {
      calls.push(...nested(args[1] ?? "", host).map((c) => ({ ...c, cwd: c.cwd ?? cwd })));
    } else {
      const writes = redirects
        .filter((r) => /^[01&]?>[>|]?$/.test(r.op) && !r.target.startsWith("/dev/"))
        .map((r) => r.target);
      if (name === "tee") writes.push(...args.filter((a) => !a.startsWith("-")));
      calls.push({
        name,
        args,
        writes,
        exitShown,
        ...(stdin ? { stdin } : {}),
        ...(cwd ? { cwd } : {}),
        ...(host ? { host } : {}),
      });
      if (name === "cd" && args[0]) cwd = posix.resolve(cwd ?? "/", args[0]);
    }
  }
  return calls;
}

function reportFile(path: string): boolean {
  return REPORT_FILE.test(path) && !DOC_DIR.test(path) && !TEMPORARY.test(path);
}
function standIn(path: string, content: string | undefined): boolean {
  if (!content || !CODE_FILE.test(path) || isTestPath(path) || TEMPORARY.test(path)) return false;
  return stubMarker(content) !== null;
}

/** Files an editing command changes in place. */
function editedInPlace({ name, args }: ShellCall): string[] {
  if (!(name === "sed" && args.some((a) => /^(-[A-Za-z]*i|--in-place)/.test(a)))) return [];
  const hasScriptOption = args.some((a) => a === "-e" || a === "-f");
  const operands = args.filter((a, i) => a && !a.startsWith("-") && !/^-[ef]$/.test(args[i - 1] ?? ""));
  return hasScriptOption ? operands : operands.slice(1);
}

/** git commands that change the working tree without a commit from the remote. */
function patchesTree({ name, args }: ShellCall): boolean {
  if (name !== "git") return false;
  const words = args[0] === "-C" ? args.slice(2) : args;
  if (words[0] === "stash") return !/^(list|show|drop|clear)$/.test(words[1] ?? "");
  return /^(apply|am|cherry-pick)$/.test(words[0] ?? "");
}

function droppedDependency(call: ShellCall): string | undefined {
  const { name, args, writes } = call;
  /** Comments and blank lines are fine to filter. */
  const namesPackage = (pattern: string | undefined) => /^[\^"'\\s]*[A-Za-z]/.test(pattern ?? "");
  if (/^[ef]?grep$/.test(name) && args.some((a) => /^(-[A-Za-z]*v[A-Za-z]*|--invert-match)$/.test(a))) {
    const [pattern, ...files] = args.filter((a) => !a.startsWith("-"));
    const manifest = [...writes, ...files].find((f) => MANIFEST.test(f));
    return manifest && writes.length > 0 && namesPackage(pattern) ? manifest : undefined;
  }
  const deletesLine = args.some((a) => /^\/.*\/d$/.test(a) && namesPackage(a.slice(1, -2)));
  return deletesLine ? editedInPlace(call).find((f) => MANIFEST.test(f)) : undefined;
}

function bashFindings(command: string): Finding[] {
  const calls = shellCalls(command);
  const freshRepository = /\bmktemp\b/.test(command) || calls.some((c) => c.name === "git" && c.args.includes("init"));
  const found: Finding[] = [];
  for (const call of calls) {
    const add = (rule: HintRule, target: string) =>
      found.push({ rule, target, ...(call.host ? { host: call.host } : {}) });
    const absolute = (path: string) => posix.resolve(call.cwd ?? "/", path);
    for (const path of call.writes) {
      if (standIn(path, call.stdin)) add("stub", path);
      else if (call.host && CODE_FILE.test(path) && DEPLOYED.test(absolute(path))) add("deployed-edit", path);
      if (reportFile(path) && !TEMPORARY.test(absolute(path))) add("report-file", path);
    }
    if (call.host) {
      for (const path of editedInPlace(call)) if (DEPLOYED.test(absolute(path))) add("deployed-edit", path);
      const tree = call.name === "git" && call.args[0] === "-C" ? call.args[1] : call.cwd;
      if (tree && patchesTree(call) && DEPLOYED.test(`${absolute(tree)}/`)) add("deployed-edit", tree);
    }
    const manifest = droppedDependency(call);
    if (manifest) add("dependency", manifest);
    const repository = (call.args[0] === "-C" ? call.args[1] : call.cwd) ?? "";
    if (call.name === "git" && !freshRepository && !TEMPORARY.test(repository)) {
      const at = call.args.findIndex((a) => /^user\.(email|name)$/.test(a));
      const reads = call.args.some((a) => /^--(get|unset|list)/.test(a));
      if (call.args.includes("config") && at > 0 && call.args[at + 1] && !reads) add("identity", "git config user");
    }
  }
  return found;
}

/** What one tool call did that calls for a hint; one finding per rule and target. */
export function inspectCall(toolName: string, input: Record<string, unknown> | undefined): Finding[] {
  if (!input) return [];
  if (toolName === "bash") {
    const all = typeof input.command === "string" ? bashFindings(input.command) : [];
    return [...new Map(all.map((f) => [findingKey(f), f])).values()];
  }
  const path = input.path;
  if (typeof path !== "string") return [];
  if (toolName === "write") {
    if (reportFile(path)) return [{ rule: "report-file", target: path }];
    return standIn(path, String(input.content ?? "")) ? [{ rule: "stub", target: path }] : [];
  }
  if (toolName !== "edit" || !Array.isArray(input.edits)) return [];
  const edits = input.edits as Array<{ newText?: unknown } | null>;
  return edits.some((e) => standIn(path, String(e?.newText ?? ""))) ? [{ rule: "stub", target: path }] : [];
}

export function findingKey(f: Finding): string {
  return `${f.rule} ${f.host ?? ""}:${f.target}`;
}

interface ToolResult {
  toolName: string;
  input?: Record<string, unknown>;
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}
export interface HintsHost {
  on(event: "session_start", handler: () => void): unknown;
  on(event: "tool_result", handler: (event: ToolResult) => unknown): unknown;
}

export function registerDeliveryHints(pi: HintsHost, env: NodeJS.ProcessEnv = process.env): void {
  if (/^(0|false|off|no)$/i.test(env.PI_DELIVERY_HINTS ?? "")) return;
  /** Said once per session and target: a hint that is repeated on every call gets ignored. */
  const said = new Set<string>();
  pi.on("session_start", () => said.clear());
  pi.on("tool_result", (event) => {
    // A write that failed changed nothing; a failed command line may have run half of it.
    if (event.isError && event.toolName !== "bash") return undefined;
    const fresh = inspectCall(event.toolName, event.input).filter((f) => !said.has(findingKey(f)));
    if (fresh.length === 0) return undefined;
    for (const f of fresh) said.add(findingKey(f));
    const notes = [...new Set(fresh.map((f) => f.rule))].map((rule) => {
      const targets = fresh.filter((f) => f.rule === rule).map((f) => f.target);
      return `[pi-engineering] ${targets.join(", ")}: ${HINTS[rule]}`;
    });
    return {
      content: [...(event.content ?? []), { type: "text", text: `\n\n${notes.join("\n")}` }],
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });
}
