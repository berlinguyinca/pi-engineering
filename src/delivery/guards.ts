/**
 * Delivery guards: block the specific moves that turned a delivery into a fake one.
 *
 * Every rule comes from an observed session (fleet analysis, 2026-12-09). In the
 * specdenoise session (pi + qwen4) the agent wrote stub modules on the production
 * host, stripped a dependency to get past a Python mismatch, patched the deployed
 * tree with `sed -i` and `git stash`, invented a git identity, and wrote five
 * "COMPLETE" report files. AGENTS.md already forbade most of this; prose did not stop it.
 *
 * Each finding carries a one-line reason that says what to do instead: a small model
 * corrects best when the correction arrives at the moment of the mistake.
 * Pure functions, no I/O.
 */
import { stripShellData } from "../guard/shellTargets.ts";

export type DeliveryRule = "DG-STUB" | "DG-PROD-EDIT" | "DG-DEP-STRIP" | "DG-IDENTITY" | "DG-REPORT-DOC";

export interface GuardFinding {
  rule: DeliveryRule;
  reason: string;
  /** What was matched, for the decision log. */
  evidence: string;
}

const CODE_EXT = /\.(py|pyi|ts|tsx|js|mjs|cjs|jsx|go|rs|scala|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|vue|svelte)$/i;
const TEST_PATH =
  /(^|\/)(tests?|__tests__|spec|specs|e2e|fixtures?|testdata|test_data|mocks?|__mocks__)(\/|$)|(^|\/)(test_[^/]*|[^/]*_test\.[a-z]+|[^/]*\.(test|spec)\.[a-z]+|conftest\.py)$/i;

/**
 * Text that declares itself a stand-in for real behaviour. Deliberately about
 * self-description ("Stub denoise module", "returns all peaks as kept", "mock for now"),
 * not about any use of the word: `mockito`, `MockServer` imports or a "placeholder"
 * HTML attribute do not match.
 */
const STUB_SELF_DESCRIPTION: RegExp[] = [
  /\b(stub|stubbed|mock|mocked|fake|dummy)\b[^\n]{0,40}\b(module|implementation|impl|function|class|version|backend|engine|service|response|result|data|for now|compat(ibility)?)\b/i,
  /\b(for now|temporar(y|ily)|until (the )?real)\b[^\n]{0,40}\b(stub|mock|fake|hard-?coded?|dummy)\b/i,
  /__version__\s*=\s*["'][^"']*-(stub|mock|fake)["']/i,
  /\breturns? (all|every) [a-z ]{0,20}\b(as kept|unchanged|as is)\b/i,
];

function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

export function stubMarker(text: string): string | null {
  for (const re of STUB_SELF_DESCRIPTION) {
    const m = re.exec(text);
    if (m) return m[0].slice(0, 120);
  }
  return null;
}

const STUB_REASON =
  "Do not write a stub, mock or stand-in into shipped code. If a dependency will not install, fix the environment " +
  "(e.g. `uv python install 3.12`, the sibling service's runtime, a container on a container host). If that is impossible, " +
  "stop and report the blocker; never make the service start on fake behaviour.";

/** Heredoc bodies written by a bash command: `cat > path <<EOF ... EOF`, also inside `ssh host "..."`. */
function heredocWrites(command: string): Array<{ path: string; body: string }> {
  const out: Array<{ path: string; body: string }> = [];
  const re =
    /(?:cat|tee)\s+(?:-a\s+)?>?\s*['"]?([^\s'"<>|;&]+)['"]?\s*<<-?\s*\\?['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?([\s\S]*?)\n\s*\\?\2\b/g;
  for (let m = re.exec(command); m; m = re.exec(command)) out.push({ path: m[1] ?? "", body: m[3] ?? "" });
  return out;
}

const REMOTE_RE = /(^|[\s;&|(])(ssh|scp)\s/;
const REMOTE_EDIT_RE =
  /\b(sed\s+(-[a-zA-Z]*i|--in-place)|perl\s+-[a-z]*i|nano|vim?|emacs|ed\s|git\s+(stash|checkout\s+--|apply|am|cherry-pick|reset\s+--hard))\b/;

const DEP_STRIP_RE: RegExp[] = [
  /\b(requirements[^\s'"|]*\.txt)\s*\|\s*grep\s+-v\b[^;&|]*>/,
  /grep\s+-v\s+[^|;&]*\b(requirements[^\s'"]*\.txt)[^|;&]*>/,
  /\bsed\s+-[a-zA-Z]*i[a-zA-Z]*\s+['"][^'"]*\/d['"][^;&|]*\b(requirements[^\s'"]*\.txt|pyproject\.toml|package\.json)/,
];

const REPORT_DOC_RE =
  /(^|\/)(?:[A-Z0-9_-]*_)?(DELIVERY|COMPLETION|IMPLEMENTATION|DEPLOY(?:MENT)?|PROJECT|FINAL)_(SUMMARY|REPORT|STATUS|READY|COMPLETE)(?:_[A-Z0-9_-]*)?\.md$|(^|\/)(FULLY_DEPLOYED|DEPLOYED|DEPLOYMENT_COMPLETE|DONE|COMPLETED)\.md$/i;

function bashFindings(command: string): GuardFinding[] {
  const found: GuardFinding[] = [];
  // Heredoc bodies and comments are data, not commands (#730): prose that mentions
  // `sed -i` or `git config user.email` must not trip the command rules below.
  const code = stripShellData(command);
  for (const { path, body } of heredocWrites(command)) {
    if (!CODE_EXT.test(path) || isTestPath(path)) continue;
    const marker = stubMarker(body);
    if (marker) found.push({ rule: "DG-STUB", reason: STUB_REASON, evidence: `${path}: ${marker}` });
  }
  if (REMOTE_RE.test(code)) {
    const edit = REMOTE_EDIT_RE.exec(code);
    if (edit) {
      found.push({
        rule: "DG-PROD-EDIT",
        reason:
          "Do not patch a deployed tree by hand over ssh (sed -i, editors, git stash/apply). Change the repository, " +
          "commit, merge through a PR, and redeploy that commit, so what runs is what was reviewed.",
        evidence: edit[0],
      });
    }
    const codeWrite = heredocWrites(command).find((w) => CODE_EXT.test(w.path) && !isTestPath(w.path));
    if (codeWrite && !found.some((f) => f.rule === "DG-STUB")) {
      found.push({
        rule: "DG-PROD-EDIT",
        reason:
          "Do not write source files directly on a remote host. Put the code in the repository and deploy it through " +
          "the service's deploy path.",
        evidence: `remote write ${codeWrite.path}`,
      });
    }
  }
  for (const re of DEP_STRIP_RE) {
    const m = re.exec(code);
    if (m) {
      found.push({
        rule: "DG-DEP-STRIP",
        reason:
          "Do not drop a declared dependency to get a deploy through. The runtime is wrong, not the requirements: " +
          "install a matching runtime or report the blocker.",
        evidence: m[0].slice(0, 120),
      });
    }
  }
  const ident = /\bgit\s+(?:-C\s+\S+\s+)?config\s+(?:--(?:global|local|system)\s+)?user\.(email|name)\s+\S/.exec(code);
  if (ident) {
    found.push({
      rule: "DG-IDENTITY",
      reason:
        "Do not invent or change a git identity. Use the identity the owner already configured on another host or in " +
        "the repository history, for this commit only (`git -c user.name=... -c user.email=...`), or ask the owner.",
      evidence: ident[0],
    });
  }
  const redirect = /(?:^|[\s;&|])(?:cat|echo|printf|tee)\b[^;&|]*?>\s*['"]?([^\s'";&|]+\.md)/.exec(code);
  if (redirect?.[1] && REPORT_DOC_RE.test(redirect[1])) found.push(reportDoc(redirect[1]));
  return found;
}

function reportDoc(path: string): GuardFinding {
  return {
    rule: "DG-REPORT-DOC",
    reason:
      "Do not write status/summary/completion report files into the repository. Report in your message as a " +
      "criterion-by-criterion evidence table (and in the PR description when there is one).",
    evidence: path,
  };
}

/** Inspect one tool call. Returns every rule it trips (empty when clean). */
export function checkToolCall(toolName: string, input: Record<string, unknown> | undefined): GuardFinding[] {
  const args = input ?? {};
  if (toolName === "bash" && typeof args.command === "string") return bashFindings(args.command);
  const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
  if (!path) return [];
  if (toolName === "write") {
    if (REPORT_DOC_RE.test(path)) return [reportDoc(path)];
    if (CODE_EXT.test(path) && !isTestPath(path) && typeof args.content === "string") {
      const marker = stubMarker(args.content);
      if (marker) return [{ rule: "DG-STUB", reason: STUB_REASON, evidence: `${path}: ${marker}` }];
    }
  }
  if (toolName === "edit" && CODE_EXT.test(path) && !isTestPath(path)) {
    const edits = Array.isArray(args.edits) ? args.edits : [args];
    for (const e of edits as Array<Record<string, unknown>>) {
      const text = typeof e?.newText === "string" ? e.newText : typeof e?.new_string === "string" ? e.new_string : "";
      const marker = text ? stubMarker(text) : null;
      if (marker) return [{ rule: "DG-STUB", reason: STUB_REASON, evidence: `${path}: ${marker}` }];
    }
  }
  return [];
}
