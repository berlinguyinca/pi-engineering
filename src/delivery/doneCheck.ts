/**
 * The done check (docs/usage.md, "Done check"): when the agent closes with "done", compare that with
 * what the session changed and what was run after the last change.
 *
 * It asks only about what really happened in the session: code that changed in a project with a
 * build or tests, a UI file nobody looked at, a push, a deployment, a stand-in or a hand edit that
 * is still there. Every open item is raised once. The agent is never told to go ahead with
 * something the operator may want to decide.
 *
 * PI_DONE_CHECK: `audit` (default) only writes its verdicts to a log; `guide` sends the agent back
 * to work with the open items; `off` turns it off. No call is ever blocked.
 */
import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { extractWriteTargets } from "../guard/shellTargets.ts";
import { completionClaim } from "./claims.ts";
import { type Outcome, commandRuns } from "./commands.ts";
import { type Finding, inspectCall } from "./hints.ts";
import { isTestPath, stubMarker } from "./standin.ts";
import type { VerifyDetails } from "./tools.ts";
import type { CiStatus } from "./verifyCi.ts";

const CODE_FILE =
  /\.(py|pyi|ts|tsx|mts|cts|js|mjs|cjs|jsx|go|rs|scala|sc|java|kt|kts|rb|php|cs|c|cc|cpp|h|hpp|swift|vue|svelte)$|(^|\/)(package\.json|tsconfig[^/]*\.json|Cargo\.toml|go\.mod|pom\.xml|build\.sbt|pyproject\.toml|requirements[^/]*\.txt)$/;
const UI_FILE = /\.(html?|css|scss|sass|less|tsx|jsx|vue|svelte)$/i;
const TEMPORARY = /^\/(tmp|private\/tmp|var\/tmp|dev)\//;

export interface Project {
  build?: string;
  tests?: string;
}

/** How the project a file belongs to is built and tested: read from the nearest manifest above the file. */
export function projectOf(file: string): Project {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const has = (name: string) => existsSync(join(dir, name));
    const read = (name: string) => {
      try {
        return readFileSync(join(dir, name), "utf8");
      } catch {
        return "";
      }
    };
    if (has("package.json")) {
      let scripts: Record<string, unknown> = {};
      try {
        scripts = (JSON.parse(read("package.json")) as { scripts?: Record<string, unknown> }).scripts ?? {};
      } catch {
        // an unreadable manifest names no commands
      }
      const build = ["typecheck", "build", "compile"].find((k) => k in scripts);
      return {
        ...(build ? { build: `npm run ${build}` } : has("tsconfig.json") ? { build: "npx tsc --noEmit" } : {}),
        ...("test" in scripts && !/no test specified/.test(String(scripts.test)) ? { tests: "npm test" } : {}),
      };
    }
    if (has("Cargo.toml")) return { build: "cargo build", tests: "cargo test" };
    if (has("go.mod")) return { build: "go build ./...", tests: "go test ./..." };
    if (has("pom.xml")) return { build: "mvn -q test-compile", tests: "mvn test" };
    if (has("build.sbt")) return { build: "sbt compile", tests: "sbt test" };
    if (has("build.gradle") || has("build.gradle.kts")) return { build: "./gradlew assemble", tests: "./gradlew test" };
    if (has("pyproject.toml") || has("setup.py") || has("pytest.ini")) {
      const tested = has("pytest.ini") || has("tests") || has("test") || /\[tool\.pytest/.test(read("pyproject.toml"));
      return tested ? { tests: "pytest" } : {};
    }
    if (has(".git") || dirname(dir) === dir) return {};
  }
}

/** A server on this machine or a private network may serve the working copy; a public site serves what was shipped. */
function publicSite(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const host = new URL(url).hostname;
  const isPrivate =
    /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|0)\.|^\[|\.(local|localhost|internal|lan|ts\.net)$/;
  return host.includes(".") && !isPrivate.test(host);
}

export interface Problem {
  code: string;
  /** The change or check it is about: the same item is raised only once. */
  key: string;
  text: string;
  next: string;
  /** The verify tool `next` names. */
  tool?: string;
}

interface Check {
  seq: number;
  outcome: Outcome;
}
type CheckKind = "test" | "build" | "web" | "ci" | "deploy" | "stubs" | "commit";

export class DoneState {
  private seq = 0;
  private code = 0;
  private ui = 0;
  private push = 0;
  private deploy = 0;
  private project: Project = {};
  private readonly checks = new Map<CheckKind, Check>();
  private readonly findings: Array<{ seq: number; finding: Finding; path: string }> = [];

  next(): number {
    return ++this.seq;
  }

  changed(seq: number, file: string): void {
    const project = CODE_FILE.test(file) ? projectOf(file) : {};
    // A loose script belongs to no project: there is nothing to build or run for it.
    if (project.build || project.tests) {
      this.code = Math.max(this.code, seq);
      this.project = { ...this.project, ...project };
    }
    if (UI_FILE.test(file) && !isTestPath(file)) this.ui = Math.max(this.ui, seq);
  }
  pushed(seq: number): void {
    this.push = Math.max(this.push, seq);
  }
  deployed(seq: number): void {
    this.deploy = Math.max(this.deploy, seq);
  }
  found(seq: number, finding: Finding, path: string): void {
    this.findings.push({ seq, finding, path });
  }
  /** The latest run of a kind counts, not the best one; of several in one call, the worst. */
  checked(kind: CheckKind, seq: number, outcome: Outcome): void {
    const last = this.checks.get(kind);
    const worse =
      ["pass", "unknown", "fail"].indexOf(outcome) > ["pass", "unknown", "fail"].indexOf(last?.outcome ?? "");
    if (!last || seq > last.seq || (seq === last.seq && worse)) this.checks.set(kind, { seq, outcome });
  }

  /** Did anything leave this machine after the last UI change? Else a public site cannot show it. */
  uiShipped(): boolean {
    return Math.max(this.push, this.deploy) > this.ui;
  }

  /** What is open now, in the order to work on it. */
  problems(): Problem[] {
    const out: Problem[] = [];
    /** One problem when the latest `kind` check after `since` is missing, failed or unclear. */
    const need = (
      kind: CheckKind,
      since: number,
      say: { missing: string; fail: string; unclear: string; next: string; tool?: string },
    ) => {
      const check = this.checks.get(kind);
      // The same number is the same call (`sed -i ... && npm test`): its check counts.
      const fresh = check && check.seq >= since ? check : undefined;
      if (fresh?.outcome === "pass") return;
      const state = !fresh ? "missing" : fresh.outcome === "fail" ? "fail" : "unclear";
      out.push({
        code: `${kind}-${state}`,
        key: `${kind}-${state}@${state === "fail" ? fresh?.seq : since}`,
        text: say[state],
        next: say.next,
        ...(say.tool ? { tool: say.tool } : {}),
      });
    };
    const { build, tests } = this.project;
    if (this.code > 0) {
      if (build)
        need("build", this.code, {
          missing: "No build is visible here after the last code change.",
          fail: "The last build failed.",
          unclear: "The result of the last build is not visible.",
          next: `Run \`${build}\` and fix what it reports.`,
        });
      if (tests)
        need("test", this.code, {
          missing: "No test run is visible here after the last code change.",
          fail: "The last test run failed.",
          unclear: "The last test run does not show whether it passed (its exit code was hidden, e.g. by a pipe).",
          next: `Run \`${tests}\` (with \`set -o pipefail\` if you pipe it) and fix the code until it passes.`,
        });
    }
    if (this.ui > 0)
      need("web", this.ui, {
        missing: "A web UI was changed and nobody looked at it in a browser.",
        fail: "The last look at the web UI found defects.",
        unclear:
          "The last look at the web UI did not show the change: it did not finish, or it was a public site that does not have it yet.",
        next: "Open the changed pages with verify_web, look at the screenshots and fix the defects.",
        tool: "verify_web",
      });
    for (const { seq, finding, path } of this.findings) {
      const where = finding.host ? `${finding.host}:${finding.target}` : finding.target;
      if (finding.rule === "stub" && (finding.host ? !this.passedAfter("stubs", seq) : stillStandIn(path)))
        out.push({
          code: "stub",
          key: `stub@${where}`,
          text: `${where} is still a stand-in.`,
          next: "Replace the stand-in with the real implementation and check with verify_stubs, or report it as a blocker.",
          tool: "verify_stubs",
        });
      if (finding.rule === "deployed-edit" && !this.passedAfter("commit", seq))
        out.push({
          code: "deployed-edit",
          key: `deployed-edit@${where}`,
          text: `${where} was edited by hand on the server, so what runs is not what is in git.`,
          next: "Bring the change into the repository, and say in your report that the server still has the hand edit.",
        });
    }
    if (this.push > 0) {
      if (this.code > this.push)
        out.push({
          code: "unpushed",
          key: `unpushed@${this.code}`,
          text: "Code changed after the last push, so CI has not seen it.",
          next: "Say in your report which changes are not pushed, or push them if that is part of the task.",
        });
      need("ci", this.push, {
        missing: "The work was pushed, but its CI result was not checked.",
        fail: "CI failed.",
        unclear: "The CI result is not known.",
        next: "Call verify_ci, and fix what fails.",
        tool: "verify_ci",
      });
    }
    if (this.deploy > 0)
      need("deploy", this.deploy, {
        missing: "Something was deployed, but not checked from outside.",
        fail: "The last check of the deployment failed.",
        unclear: "The last check of the deployment did not finish.",
        next: "Check the running service with verify_deploy, or say why it cannot be reached.",
        tool: "verify_deploy",
      });
    return out;
  }

  private passedAfter(kind: CheckKind, seq: number): boolean {
    const check = this.checks.get(kind);
    return check !== undefined && check.seq > seq && check.outcome === "pass";
  }
}

function stillStandIn(path: string): boolean {
  try {
    return stubMarker(readFileSync(path, "utf8")) !== null;
  } catch {
    return false; // deleted
  }
}

export type DoneCheckMode = "off" | "audit" | "guide";
/** Anything unrecognised is `audit`, which changes nothing the agent sees. */
export function doneCheckMode(env: NodeJS.ProcessEnv = process.env): DoneCheckMode {
  const value = (env.PI_DONE_CHECK ?? "").trim().toLowerCase();
  if (value === "guide") return "guide";
  return /^(0|false|off|no)$/.test(value) ? "off" : "audit";
}

/** Times one prompt's run is sent back at most. */
const MAX_ROUNDS = 3;

export function doneMessage(problems: Problem[]): string {
  return [
    "You said this is done, but these points are open:",
    ...problems.map((p, i) => `${i + 1}. ${p.text} ${p.next}`),
    "Work through them. If one does not apply or needs a decision from the operator, say so instead. Then report what was checked, and what was not.",
  ].join("\n");
}

interface CallEvent {
  toolCallId?: string;
  toolName: string;
  input?: Record<string, unknown>;
}
interface ResultEvent extends CallEvent {
  content?: Array<{ type?: string; text?: string }>;
  details?: unknown;
  isError?: boolean;
}
interface SettleEvent {
  outcome?: string;
  continue?: boolean;
  entries?: unknown[];
  context?: { llmMessages?: Array<{ role?: string; content?: unknown }> };
}
interface Ctx {
  cwd?: string;
  ui?: { notify?(message: string, type?: string): void };
}
export interface DoneCheckHost {
  on(event: string, handler: (event: never, ctx: never) => unknown): unknown;
  getActiveTools?(): string[];
  setActiveTools?(names: string[]): void;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: { type?: string; text?: string }) => (part?.type === "text" ? part.text : "")).join("\n");
}

const OUTCOME: Record<CiStatus, Outcome> = { pass: "pass", fail: "fail", unknown: "unknown", not_applicable: "pass" };

export function registerDoneCheck(
  pi: DoneCheckHost,
  options: { mode?: DoneCheckMode; logPath?: string; env?: NodeJS.ProcessEnv } = {},
): void {
  const env = options.env ?? process.env;
  const mode = options.mode ?? doneCheckMode(env);
  if (mode === "off") return;
  const home = env.PI_ENGINEERING_HOME?.trim() || join(homedir(), ".pi", "pi-engineering");
  const logPath = options.logPath ?? join(home, "done-check.jsonl");

  let state = new DoneState();
  let raised = new Set<string>();
  let rounds = 0;
  /** With parallel calls a result can arrive after a later change: evidence counts from when a call started. */
  const started = new Map<string, number>();

  const log = async (record: object) => {
    try {
      await mkdir(dirname(logPath), { recursive: true });
      await appendFile(logPath, `${JSON.stringify({ time: new Date().toISOString(), mode, ...record })}\n`, {
        mode: 0o600,
      });
    } catch {
      // The log is diagnostic; without it the check still works.
    }
  };

  pi.on("session_start", () => {
    state = new DoneState();
    raised = new Set();
    rounds = 0;
    started.clear();
  });
  pi.on("before_agent_start", () => {
    rounds = 0;
  });

  pi.on("tool_call", ((event: CallEvent) => {
    if (event.toolCallId) started.set(event.toolCallId, state.next());
  }) as never);

  pi.on("tool_result", ((event: ResultEvent, ctx: Ctx) => {
    const seq = started.get(event.toolCallId ?? "") ?? state.next();
    started.delete(event.toolCallId ?? "");
    const cwd = ctx?.cwd ?? process.cwd();
    const failed = event.isError === true;
    const input = event.input ?? {};
    const changed = (target: string, at: number, base = cwd) => {
      const file = resolve(base, target);
      if (file.startsWith(`${cwd}/`) || !TEMPORARY.test(file)) state.changed(at, file);
    };
    if (event.toolName === "bash") {
      const command = String(input.command ?? "");
      const runs = commandRuns(command, textOf(event.content), failed);
      for (const { kind, outcome } of runs) {
        if (kind === "push") state.pushed(seq);
        else if (kind === "deploy") state.deployed(seq);
        else state.checked(kind === "browser" ? "web" : kind, seq, outcome);
      }
      // `sed -i ... && npm test` tested its own change. Any other change counts from when it was finished,
      // so a test that ran beside it is no evidence.
      const at = runs.length > 0 ? seq : state.next();
      const into = /^\s*cd\s+(["']?)([^\s"';&|$`~]+)\1\s*(&&|;|\n)/.exec(command)?.[2] ?? ".";
      for (const target of extractWriteTargets(command)) changed(target, at, resolve(cwd, into));
    } else if ((event.toolName === "write" || event.toolName === "edit") && !failed && typeof input.path === "string") {
      changed(input.path, state.next());
    } else if (/^verify_(web|deploy|stubs|ci)$/.test(event.toolName)) {
      const details = event.details as VerifyDetails | undefined;
      if (!details?.check) return;
      const elsewhere = details.check === "web" && publicSite(details.target) && !state.uiShipped();
      const outcome = OUTCOME[details.status];
      state.checked(details.check, seq, elsewhere && outcome === "pass" ? "unknown" : outcome);
      if (details.commit) state.checked("commit", seq, "pass");
    }
    if (failed && event.toolName !== "bash") return;
    // A finding is as late as the change itself: a scan that ran beside it is no evidence.
    for (const f of inspectCall(event.toolName, input)) {
      if (f.rule === "stub" || f.rule === "deployed-edit") state.found(state.next(), f, resolve(cwd, f.target));
    }
  }) as never);

  pi.on("agent_before_settle", (async (event: SettleEvent, ctx: Ctx) => {
    // Aborted and failed runs belong to the recovery handlers; a run that already goes on is not closing.
    if ((event.outcome && event.outcome !== "completed") || event.continue) return undefined;
    const answers = (event.context?.llmMessages ?? []).filter((m) => m.role === "assistant");
    const claim = completionClaim(textOf(answers.at(-1)?.content));
    if (!claim) return undefined;
    const open = state.problems();
    const fresh = open.filter((p) => !raised.has(p.key));
    const goOn = mode === "guide" && fresh.length > 0 && rounds < MAX_ROUNDS;
    await log({ cwd: ctx?.cwd, claim, open: open.map((p) => p.code), new: fresh.map((p) => p.code), sentBack: goOn });
    for (const p of fresh) raised.add(p.key);
    if (goOn) {
      rounds += 1;
      const active = pi.getActiveTools?.() ?? [];
      const named = fresh.flatMap((p) => (p.tool && !active.includes(p.tool) ? [p.tool] : []));
      if (named.length > 0) pi.setActiveTools?.([...active, ...new Set(named)]);
      const content = doneMessage(fresh);
      const entry = { type: "custom_message", customType: "pi-engineering:done-check", content, display: true };
      return { entries: [...(event.entries ?? []), entry], continue: true };
    }
    if (mode === "guide" && open.length > 0 && rounds > 0)
      ctx?.ui?.notify?.(`Not verified: ${open.map((p) => p.text).join(" ")}`, "warning");
    return undefined;
  }) as never);
}
