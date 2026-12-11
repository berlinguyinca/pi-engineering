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
  /(^|\/)(tests?|__tests__|spec|specs|e2e|fixtures?|testdata|test_data|testing|testutils?|mocks?|__mocks__|fakes?|stubs?|\.storybook)(\/|$)|(^|\/)(test_[^/]*|[^/]*_test\.[a-z]+|[^/]*\.(test|spec|stories)\.[a-z]+|conftest\.py|(mock|fake|stub)s?_[^/]*|[^/]*_(mock|fake|stub)s?\.[a-z]+)$/i;

/**
 * Text that declares itself a stand-in for real behaviour. Deliberately about
 * self-description ("Stub denoise module", "returns all peaks as kept", "mock for now"),
 * not about any use of the word: `mockito`, `MockServer` imports or a "placeholder"
 * HTML attribute do not match.
 */
const STUB_SELF_DESCRIPTION: RegExp[] = [
  /\b(stub|stubbed|mock|mocked|fake|dummy)\b[^\n]{0,40}\b(module|implementation|impl|function|backend|engine|service|response|result|for now|compat(ibility)?)\b/i,
  /\b(for now|temporar(y|ily)|until (the )?real)\b[^\n]{0,40}\b(stub|mock|fake|hard-?coded?|dummy)\b/i,
  /__version__\s*=\s*["'][^"']*-(stub|mock|fake)["']/i,
  /\breturns? (all|every) [a-z ]{0,20}\bas kept\b/i,
];

function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/** Content carrying this marker may describe stand-ins (e.g. this module's own sources). */
export const ALLOW_STUB_TEXT = "pi-delivery: allow-stub-text";

export function stubMarker(text: string): string | null {
  if (text.includes(ALLOW_STUB_TEXT)) return null;
  for (const re of STUB_SELF_DESCRIPTION) {
    const m = re.exec(text);
    if (m) return m[0].slice(0, 120);
  }
  return null;
}

const STUB_REASON =
  "This puts a stand-in into shipped code, so the service would run on fake behaviour. Replace it with the real implementation: if a dependency will not install, fix the environment " +
  "(e.g. `uv python install 3.12`, the sibling service's runtime, a container on a container host). If that is impossible, " +
  "report the blocker. verify_stubs must come back clean before this is done.";

/** Heredoc bodies written by a bash command: `cat > path <<EOF ... EOF`, also inside `ssh host "..."`. */
function heredocWrites(command: string): Array<{ path: string; body: string }> {
  const out: Array<{ path: string; body: string }> = [];
  const pathFirst =
    /(?:cat|tee)\s+(?:-a\s+)?>?\s*['"]?([^\s'"<>|;&]+)['"]?\s*<<-?\s*\\?['"]?([A-Za-z_][A-Za-z0-9_]*)\\?['"]?([\s\S]*?)\n\s*\\?\2\b/g;
  const tagFirst =
    /(?:cat|tee)\s*<<-?\s*\\?['"]?([A-Za-z_][A-Za-z0-9_]*)\\?['"]?\s*(?:\|\s*tee\s+(?:-a\s+)?|>>?\s*)['"]?([^\s'"<>|;&]+)['"]?([\s\S]*?)\n\s*\\?\1\b/g;
  for (const m of command.matchAll(pathFirst)) out.push({ path: m[1] ?? "", body: m[3] ?? "" });
  for (const m of command.matchAll(tagFirst)) out.push({ path: m[2] ?? "", body: m[3] ?? "" });
  return out;
}

/**
 * The remote command text of each `ssh [opts] host <cmd>`: the quoted argument, or the
 * unquoted rest of that segment. Local commands around the ssh call are not part of it
 * (`sed -i s/a/b/ src/x.py && ssh prod systemctl restart svc` edits locally).
 */
export function remoteCommands(command: string): string[] {
  const out: string[] = [];
  const re =
    /(?:^|[\s;&|(])ssh\s+(?:-[46AaCfGgKkMNnqsTtVvXxYy]+\s+|-[BbcDEeFIiJLlmOoPpQRSWw]\s*\S+\s+)*[^\s-]\S*\s+(?:(["'])([\s\S]*?)(?<!\\)\1|([^\n;&|]+))/g;
  for (const m of command.matchAll(re)) out.push((m[2] ?? m[3] ?? "").trim());
  return out.filter((r) => r.length > 0);
}

const REMOTE_EDIT_RE =
  /\b(sed\s+(-[a-zA-Z]*i\S*|--in-place)|perl\s+-[a-z]*i|nano|vim?|emacs|git\s+(stash|checkout\s+--|apply|am|cherry-pick|reset\s+--hard))\b/;

/** A redirect/tee into a source file, or a Python open(..., "w"), inside a remote command. */
const REMOTE_CODE_WRITE =
  /(?:>>?|\btee\s+(?:-a\s+)?)\s*['"]?([^\s'";&|<>]+\.(?:py|pyi|ts|tsx|js|mjs|cjs|go|rs|java|kt|rb|php|scala))\b|\bopen\([^)]*,\s*\\?['"][wa]/i;

/** Dropping a declared dependency; a comment/blank-line filter (`grep -v '^#'`) is not one. */
const DEP_STRIP_RE: RegExp[] = [
  /\b(requirements[^\s'"|]*\.txt)\s*\|\s*grep\s+-[a-zA-Z]*v[a-zA-Z]*\s+(?!['"]?\^?\s*(#|\$|['"]))[^;&|]*>/,
  /\bgrep\s+-[a-zA-Z]*v[a-zA-Z]*\s+(?!['"]?\^?\s*(#|\$|['"]))[^|;&]*\b(requirements[^\s'"]*\.txt)[^|;&]*>/,
  /\bsed\s+-[a-zA-Z]*i\S*\s+['"]\/(?!\^?\s*(#|\$))[^'"]*\/d['"][^;&|]*\b(requirements[^\s'"]*\.txt|pyproject\.toml|package\.json)/,
];

const REPORT_DOC_RE =
  /(^|\/)(?:[A-Z0-9_-]*_)?(DELIVERY|COMPLETION|IMPLEMENTATION|DEPLOY(?:MENT)?|FINAL|CURRENT|INTEGRATION_TEST|TEST|PROGRESS|STATUS)_(SUMMARY|REPORT|STATUS|READY|COMPLETE)(?:_[A-Z0-9_-]*)?\.md$|(^|\/)(FULLY_[A-Z]+|DEPLOYED|DEPLOYMENT_COMPLETE|DONE|COMPLETED|(?:COMPLETE|[A-Z0-9]+)_IMPLEMENTATION|[A-Z0-9_]*_FIX(?:ES)?_(?:SUMMARY|APPLIED|DONE))\.md$/;
const DOC_DIRS = /(^|\/)(docs?|analysis|reports?|notes|specs?)\//i;
const isReportDoc = (path: string): boolean => REPORT_DOC_RE.test(path) && !DOC_DIRS.test(path);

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
  for (const remote of remoteCommands(code)) {
    const edit = REMOTE_EDIT_RE.exec(remote);
    const write = REMOTE_CODE_WRITE.exec(remote);
    if (edit) {
      found.push({
        rule: "DG-PROD-EDIT",
        reason:
          "This edits a deployed tree by hand, so what runs no longer matches git. Make the same change in the repository, " +
          "commit, merge it through a PR, redeploy that commit, and confirm it with verify_deploy expect_commit.",
        evidence: edit[0],
      });
    } else if (write && !found.some((f) => f.rule === "DG-STUB")) {
      found.push({
        rule: "DG-PROD-EDIT",
        reason:
          "This writes source code directly on a remote host. Put the code in the repository and deploy it through " +
          "the service's deploy path, then confirm the commit with verify_deploy expect_commit.",
        evidence: `remote write ${write[1] ?? write[0]}`,
      });
    }
  }
  for (const re of DEP_STRIP_RE) {
    const m = re.exec(code);
    if (m) {
      found.push({
        rule: "DG-DEP-STRIP",
        reason:
          "This drops a declared dependency; the feature that needs it will break. The runtime is the problem, not the " +
          "requirements: install a matching runtime (e.g. `uv python install 3.12`) and restore the dependency.",
        evidence: m[0].slice(0, 120),
      });
      break;
    }
  }
  // Quoted strings are arguments, not commands: `echo "run git config user.email x"`.
  const words = code.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
  const ident = /\bgit\s+(?:-C\s+\S+\s+)?config\s+(?:--(?:global|local|system)\s+)?user\.(email|name)\s+\S/.exec(words);
  if (ident) {
    found.push({
      rule: "DG-IDENTITY",
      reason:
        "This sets a git identity for every later commit. Prefer the owner's identity from the repository history, " +
        "for one commit only (`git -c user.name=... -c user.email=... commit`), and undo the config change.",
      evidence: ident[0],
    });
  }
  const redirect = /(?:^|[\s;&|])(?:cat|echo|printf|tee)\b[^;&|]*?>\s*['"]?([^\s'";&|]+\.md)/.exec(code);
  if (redirect?.[1] && isReportDoc(redirect[1])) found.push(reportDoc(redirect[1]));
  return found;
}

function reportDoc(path: string): GuardFinding {
  return {
    rule: "DG-REPORT-DOC",
    reason:
      "Status/summary report files clutter the repository and go stale. Put the report in your final message as a " +
      "criterion | result | evidence table (and in the PR description), and remove this file.",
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
    if (isReportDoc(path)) return [reportDoc(path)];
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
