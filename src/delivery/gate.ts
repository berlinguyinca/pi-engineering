/**
 * Completion gate: "done" is derived from fresh evidence, never declared.
 *
 * Done means, after the last change: the project compiles, the local tests pass, and,
 * when the work was pushed, CI passes. Plus, where they apply: web pages seen in a
 * browser, a deployment probed from outside, no stand-in code.
 *
 * The session state records, in tool-call order, what changed (code, web files, deployed
 * services, pushes) and what was verified (builds, test runs, verify_* tools) with
 * pass/fail. When the agent is about to settle, `evaluateSettle` compares the final
 * message against that record and yields a short numbered list of next steps. The
 * register module sends that list back to the agent so it keeps working (guide) or
 * only records it (audit_only). Nothing is blocked.
 *
 * Pure state + functions; no I/O.
 */
import type { DeliveryClass } from "./classify.ts";
import type { GuardFinding } from "./guards.ts";
import type { ProjectProfile } from "./project.ts";

export type CheckKind = "build" | "test" | "ci" | "web" | "deploy" | "stubs";

export interface CheckRecord {
  kind: CheckKind;
  seq: number;
  ok: boolean;
  summary: string;
  target?: string;
  /** For web checks: paths that answered 2xx. */
  covered?: string[];
  /** For deploy checks: the expected commit was confirmed live. */
  commit?: boolean;
}

export class DeliveryState {
  seq = 0;
  delivery: DeliveryClass = { delivery: false, web: false, deploy: false, reasons: [], routes: [] };
  lastMutationSeq = 0;
  /** Last change to source code or build files: build and tests must postdate it. */
  lastCodeSeq = 0;
  /** Last successful push / PR creation: CI must postdate it. */
  lastPushSeq = 0;
  lastDeploySeq = 0;
  project: ProjectProfile = { build: false, tests: false };
  /** Hand edits of a deployed tree: cleared by verifying a deployed commit afterwards. */
  prodEdits: Array<{ seq: number; finding: GuardFinding }> = [];
  webTouchedSeq = 0;
  mutations = 0;
  checks: CheckRecord[] = [];
  stubFindings: Array<{ seq: number; finding: GuardFinding }> = [];
  urls: string[] = [];
  roundsThisTurn = 0;
  lastPrompt = "";

  /** A new or resumed session is a new episode: nothing from the previous one carries over. */
  reset(): void {
    Object.assign(this, new DeliveryState());
  }

  /** A new user prompt: classification is sticky (a delivery stays one), rounds reset. */
  onPrompt(cls: DeliveryClass, prompt: string): void {
    this.delivery = {
      delivery: this.delivery.delivery || cls.delivery,
      web: this.delivery.web || cls.web,
      deploy: this.delivery.deploy || cls.deploy,
      reasons: [...new Set([...this.delivery.reasons, ...cls.reasons])],
      routes: [...new Set([...this.delivery.routes, ...cls.routes])],
    };
    this.roundsThisTurn = 0;
    this.lastPrompt = prompt;
    this.noteUrls(prompt);
  }

  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  noteUrls(text: string): void {
    for (const m of text.matchAll(/https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s"'`)<>\]]*)?/g)) {
      const u = m[0].replace(/[.,;:]+$/, "");
      if (/github\.com|githubusercontent|pypi\.org|npmjs|example\.com/.test(u)) continue;
      this.urls = [...this.urls.filter((x) => x !== u), u].slice(-20);
    }
  }

  recordMutation(seq: number, opts: { web?: boolean; deploy?: boolean; code?: boolean } = {}): void {
    this.mutations += 1;
    this.lastMutationSeq = Math.max(this.lastMutationSeq, seq);
    if (opts.code) this.lastCodeSeq = Math.max(this.lastCodeSeq, seq);
    if (opts.web) this.webTouchedSeq = Math.max(this.webTouchedSeq, seq);
    if (opts.deploy) this.lastDeploySeq = Math.max(this.lastDeploySeq, seq);
  }

  recordCheck(rec: CheckRecord): void {
    this.checks.push(rec);
  }

  recordPush(seq: number): void {
    this.lastPushSeq = Math.max(this.lastPushSeq, seq);
  }

  recordProdEdit(seq: number, finding: GuardFinding): void {
    this.prodEdits.push({ seq, finding });
  }

  recordStub(seq: number, finding: GuardFinding): void {
    this.stubFindings.push({ seq, finding });
  }

  /** The most recent check of a kind at or after `since`. */
  latest(kind: CheckKind, since = 0): CheckRecord | undefined {
    for (let i = this.checks.length - 1; i >= 0; i--) {
      const c = this.checks[i];
      if (c && c.kind === kind && c.seq >= since) return c;
    }
    return undefined;
  }
}

/**
 * Completion claims. Each form needs a completion predicate; bare words that also
 * describe progress ("I fixed the typo", "what is working", "Done reading the logs")
 * are not claims. A match preceded closely by a negation ("not fixed yet") is ignored.
 */
const CLAIM_FORMS: RegExp[] = [
  /🎉/u,
  /✅\s*(all|done|deployed|complete|working|passing)/iu,
  /\b(deployment|implementation|the (task|work|feature|fix|site|website|service|app|application|platform|server|page|pages))\s+(is|has been|are|have been)\s+(now\s+)?(complete|completed|done|finished|deployed|live)\b/i,
  /\b(deployment|deploy|rollout|release)\s+(is\s+)?(complete|completed|done|finished|successful|succeeded)\b/i,
  /\b(fully|successfully)\s+(deployed|implemented|completed|working|operational|functional)\b/i,
  /\b(is|are)\s+now\s+(live|deployed|working|operational|fixed|done|complete|ready)\b/i,
  /\b(is|are)\s+(live|deployed|production[- ]ready|operational)\b/i,
  /\ball (tests|checks|endpoints|pages) (pass|passed|passing|green|work|working)\b/i,
  /\bproduction[- ]ready\b/i,
  /\bready (for|to) (use|merge|production)\b/i,
  /\b(it|everything) (now )?works\b/i,
  /\b(has|have) been fixed\b/i,
  /\b(really|all|now|fully)\s+(done|complete|finished)\b/i,
  /\beverything is (done|complete|finished)\b/i,
  /(^|[.!]\s+)(all\s+)?(done|complete|completed|finished|fixed)[.!]?\s*$/im,
  // "Done." / "Done!" / "Done:" / "Done —" opening a line ("Done reading the logs" has no punctuation).
  /^\W*(all\s+)?(done|complete|completed|finished|fixed)\s*[.!:—–-](\s|$)/im,
];
const NEGATION = /\b(not|never|no longer|isn't|aren't|hasn't|haven't|wasn't|weren't|nothing)\b[^.!?\n]{0,25}$/i;

export function isCompletionClaim(text: string): boolean {
  for (const re of CLAIM_FORMS) {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    for (const m of text.matchAll(g)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
      const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 12);
      if (NEGATION.test(before) || /^\s*yet\b/i.test(after)) continue;
      return true;
    }
  }
  return false;
}

/**
 * Asking permission the operator already gave. Only counted when the question asks to do
 * the very action the operator's latest prompt requested ("deploy please" ... "Shall I deploy?"),
 * and never for choices ("X or Y?") or destructive/production-data actions, which are fair to ask.
 */
const ASK_RE =
  /(would you like me to|do you want me to|shall i|should i|want me to|let me know if you(?:'d| would) like me to|if you(?:'d| would) like,? i can)\s+(?<asked>[^?\n]{0,120})\?*\s*$/i;
const ACTIONS = [
  "deploy",
  "push",
  "merge",
  "proceed",
  "continue",
  "start",
  "implement",
  "build",
  "fix",
  "test",
  "run",
  "finish",
  "commit",
  "release",
  "publish",
];
const FAIR_QUESTION =
  /\bor\b|\b(drop|delete|remove|wipe|truncate|destroy|force|reset|overwrite|production (database|data)|prod (db|database))\b/i;

export function askedGrantedPermission(text: string, lastPrompt: string): boolean {
  const m = ASK_RE.exec(text.trim().slice(-400));
  if (!m) return false;
  const asked = m.groups?.asked ?? "";
  if (FAIR_QUESTION.test(asked)) return false;
  return ACTIONS.some((a) => new RegExp(`\\b${a}`, "i").test(asked) && new RegExp(`\\b${a}`, "i").test(lastPrompt));
}

export interface SettleVerdict {
  /** Nothing to say: no claim, or the claim is backed. */
  pass: boolean;
  claim: boolean;
  askedPermission: boolean;
  problems: string[];
  next: string[];
}

function lastUrl(state: DeliveryState): string {
  return state.urls.at(-1) ?? "<the URL you deployed or the local server you started>";
}

export function evaluateSettle(state: DeliveryState, finalText: string): SettleVerdict {
  const text = finalText ?? "";
  const claim = isCompletionClaim(text);
  const tail = text.trim().slice(-400);
  const askedPermission = state.delivery.delivery && askedGrantedPermission(tail, state.lastPrompt);
  const problems: string[] = [];
  const next: string[] = [];

  const gated = claim && (state.delivery.delivery || state.mutations > 0);
  if (gated) {
    const since = state.lastMutationSeq;
    const p = state.project;
    // 1. Compiles, after the last code change.
    if (state.lastCodeSeq > 0 && p.build) {
      const build = state.latest("build", state.lastCodeSeq);
      if (!build) {
        problems.push("The project was not compiled after your last code change.");
        next.push(
          `Compile/typecheck the project (\`${p.buildHint ?? "the project's build command"}\`) and fix every error. If the build tool is missing, install it (e.g. brew install maven) rather than skipping this.`,
        );
      } else if (!build.ok) {
        problems.push(`The build fails: ${build.summary}`);
        next.push("Fix every compile/type error, then build again.");
      }
    }
    // 2. Local tests pass, after the last code change (the latest run counts, not the best).
    if (state.lastCodeSeq > 0 && p.tests) {
      const test = state.latest("test", state.lastCodeSeq);
      if (!test) {
        problems.push("The local tests were not run after your last code change.");
        next.push(
          `Run the full local test suite (\`${p.testHint ?? "the project's test command"}\`) and read the result.`,
        );
      } else if (!test.ok) {
        problems.push(`The local tests fail: ${test.summary}`);
        next.push(
          "Fix the code until the whole local suite passes (do not skip, delete or weaken tests), then run it again.",
        );
      }
    } else if (state.mutations > 0) {
      const fresh = ["test", "build", "web", "deploy"].some((k) => state.latest(k as CheckKind, since)?.ok);
      if (!fresh) {
        problems.push("Nothing was checked after your last change.");
        next.push("Run the project's tests (or a verify_* tool) against the current state and read the result.");
      }
    }
    // 3. CI passes, when the work was pushed.
    if (state.lastPushSeq > 0) {
      if (state.lastCodeSeq > state.lastPushSeq) {
        problems.push("There are code changes after your last push, so CI has not tested them.");
        next.push("Commit and push the latest changes.");
      }
      const ci = state.latest("ci", state.lastPushSeq);
      if (!ci) {
        problems.push("The work was pushed but CI was not checked.");
        next.push("Call verify_ci and wait for the result.");
      } else if (!ci.ok) {
        problems.push(`CI is not green: ${ci.summary}`);
        next.push("Read the failing CI logs, fix the cause, push, and call verify_ci again.");
      }
    }
    const webNeeded = state.webTouchedSeq > 0 || (state.delivery.web && state.delivery.delivery && state.mutations > 0);
    if (webNeeded) {
      const web = state.latest("web", Math.max(state.webTouchedSeq, state.lastDeploySeq));
      if (!web) {
        problems.push("A web UI was built or changed and nobody looked at it in a browser.");
        next.push(
          `Call verify_web with url=${lastUrl(state)}, routes = every page the request names, and reference = the site it must match.`,
        );
      } else if (!web.ok) {
        problems.push(`verify_web failed: ${web.summary}`);
        next.push("Fix every defect verify_web listed, then call verify_web again.");
      } else {
        const covered = new Set(web.covered ?? []);
        const missing = state.delivery.routes.filter((r) => !covered.has(r));
        if (missing.length > 0) {
          problems.push(`The request names pages that were not verified to load: ${missing.join(", ")}.`);
          next.push(
            `Serve exactly these paths (not a renamed variant), then call verify_web again: ${missing.join(", ")}.`,
          );
        }
      }
    }
    if (state.lastDeploySeq > 0 || (state.delivery.deploy && /\b(deploy|live|public|production)\b/i.test(text))) {
      const dep = state.latest("deploy", state.lastDeploySeq);
      if (!dep) {
        problems.push("A deployment was made or claimed and was not probed from outside.");
        next.push(`Call verify_deploy with url=${lastUrl(state)} (and mcp_url if the service has an MCP endpoint).`);
      } else if (!dep.ok) {
        problems.push(`verify_deploy failed: ${dep.summary}`);
        next.push("Fix every failed deploy check, then call verify_deploy again.");
      }
    }
  }

  const lastEdit = state.prodEdits.at(-1);
  if (lastEdit && (gated || claim)) {
    const redeployed = state.checks.some((c) => c.kind === "deploy" && c.ok && c.commit && c.seq > lastEdit.seq);
    if (!redeployed) {
      problems.push(
        `A deployed tree was edited by hand (${lastEdit.finding.evidence}); what runs is not what is in git.`,
      );
      next.push(
        "Make the same change in the repository, commit, push and merge it, redeploy that commit, then call verify_deploy with expect_commit.",
      );
    }
  }

  const lastStub = state.stubFindings.at(-1);
  if (lastStub && (gated || claim)) {
    const cleared = state.latest("stubs", lastStub.seq + 1)?.ok;
    if (!cleared) {
      problems.push(`Stand-in code was written this session (${lastStub.finding.evidence}).`);
      next.push(
        "Replace it with the real implementation/dependency, then call verify_stubs on the repository and on the deployed tree.",
      );
    }
  }
  const stubCheck = state.latest("stubs");
  if (claim && stubCheck && !stubCheck.ok && !problems.some((p) => p.startsWith("verify_stubs"))) {
    problems.push(`verify_stubs failed: ${stubCheck.summary}`);
    next.push("Remove every stub/mock/placeholder verify_stubs listed from shipped code.");
  }

  if (askedPermission && problems.length === 0) {
    next.push(
      "Do not ask for permission the task already grants. Continue with the next step yourself; ask only for a missing " +
        "credential no existing channel provides, an unapproved destructive or production action, or a real product decision.",
    );
  }
  return { pass: problems.length === 0 && !askedPermission, claim, askedPermission, problems, next };
}

/** The message sent back to the agent (guide) — short, numbered, imperative. */
export function gateMessage(v: SettleVerdict, round: number, maxRounds: number): string {
  const lines = [
    `NOT DONE YET (check ${round}/${maxRounds}). Done means: it compiles, all local tests pass and, if pushed, CI passes, all after your last change. ${v.problems.length > 0 ? "Still open:" : "Keep going."}`,
  ];
  for (const p of v.problems) lines.push(`- ${p}`);
  lines.push("Next steps, in order (do them yourself, no need to ask):");
  v.next.forEach((n, i) => lines.push(`${i + 1}. ${n}`));
  lines.push("Then report status as a table: criterion | result | evidence. Say NOT DONE if any row lacks evidence.");
  return lines.join("\n");
}

/** What the operator sees when the gate gives up or runs in audit mode. */
export function operatorNotice(v: SettleVerdict, mode: string): string {
  const head =
    mode === "guide" ? "Delivery gate: completion NOT verified" : "Delivery gate (audit): would have re-prompted";
  return `${head}: ${v.problems.join(" ") || "agent asked permission it already had."}`;
}
