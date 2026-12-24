/**
 * What a finished bash call was: a test run, a build, a push or a deployment, and how it ended.
 * Commands are read with the parser behind hints.ts, so `cat docs/deploy.md` or `grep pytest` is
 * neither. The exit code is only believed when nothing after the run can hide it; for
 * `npm test 2>&1 | tail -20` the printed summary decides, and without one the outcome is unknown.
 */
import { posix } from "node:path";
import { stripShellData } from "../guard/shellTargets.ts";
import { type ShellCall, shellCalls } from "./hints.ts";

export type Outcome = "pass" | "fail" | "unknown";
export interface CommandRun {
  kind: "test" | "build" | "browser" | "ci" | "push" | "deploy";
  outcome: Outcome;
}
type Kind = CommandRun["kind"];

const ASKS_ONLY = /^(--(help|version|dry-run|check-only|collect-only|co|list|listTests|list-tests|delete)|-h)$/;
const DEPLOY_DIR = /:\/(opt|srv|var\/www|usr\/local)\//;

/** `uv run --frozen pytest`, `npx --yes vitest`, `timeout 60 npm test`: the command that really runs. */
function unwrapped(words: string[]): string[] {
  let w = words;
  for (let guard = 0; guard < 6; guard++) {
    const name = posix.basename(w[0] ?? "");
    let skip = 0;
    if (/^(uv|poetry|pdm|hatch|pipenv|bundle)$/.test(name) && /^(run|exec)$/.test(w[1] ?? "")) skip = 2;
    else if (/^(npx|bunx|xvfb-run|nice|timeout)$/.test(name)) skip = 1;
    else if (/^(pnpm|yarn|npm)$/.test(name) && /^(exec|dlx|x)$/.test(w[1] ?? "")) skip = 2;
    if (skip === 0) return w;
    while (/^(-|\d+[smh]?$)/.test(w[skip] ?? ""))
      skip += /^(-p|--package|--with|-k|-s|-n)$/.test(w[skip] ?? "") ? 2 : 1;
    w = w.slice(skip);
  }
  return w;
}

function kindsOf(call: ShellCall): Kind[] {
  const [first = "", ...args] = unwrapped([call.name, ...call.args]);
  let name = posix.basename(first);
  if (args.some((a) => ASKS_ONLY.test(a))) return [];
  const goals = args.filter((a) => !a.startsWith("-"));
  const sub = goals[0] ?? "";
  const has = (re: RegExp) => goals.some((g) => re.test(g));
  // `bash scripts/test.sh`, `./deploy.sh`
  if (/^(ba|z)?sh$/.test(name)) name = posix.basename(sub);
  if (/^deploy[\w-]*(\.sh)?$/.test(name)) return ["deploy"];
  if (/^(run[-_]?)?(all[-_]?)?tests?\.sh$/.test(name)) return ["test"];

  const checks = (test: boolean, build: boolean): Kind[] => [
    ...(test ? (["test"] as const) : []),
    ...(build ? (["build"] as const) : []),
  ];
  switch (name) {
    case "pytest":
    case "py.test":
    case "tox":
    case "nox":
    case "vitest":
    case "jest":
    case "mocha":
    case "ava":
    case "rspec":
    case "phpunit":
    case "ctest":
      return ["test"];
    case "playwright":
      return sub === "test" ? ["test", "browser"] : [];
    case "tsc":
    case "vue-tsc":
    case "mypy":
    case "pyright":
      return ["build"];
    case "node":
    case "tsx":
      return checks(args.includes("--test"), false);
    case "python":
    case "python3": {
      const module = args[0] === "-m" ? args[1] : undefined;
      return checks(
        /^(pytest|unittest|tox|nox)$/.test(module ?? ""),
        /^(compileall|py_compile|mypy|pyright)$/.test(module ?? ""),
      );
    }
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": {
      const script = sub === "run" || sub === "run-script" ? (goals[1] ?? "") : sub;
      if (/^deploy\b/.test(script)) return ["deploy"];
      return checks(
        /^(t|test)(:|$)/.test(script),
        /^(build|typecheck|type-check|types|compile|check)(:|$)/.test(script),
      );
    }
    case "deno":
      return checks(sub === "test", sub === "check");
    case "go":
      return checks(sub === "test", /^(build|vet|test)$/.test(sub));
    case "cargo":
      return checks(/^(test|nextest)$/.test(sub), /^(build|check|clippy|test|nextest)$/.test(sub));
    case "dotnet":
      return checks(sub === "test", /^(build|test)$/.test(sub));
    case "mvn":
    case "mvnw": {
      const skipped = args.some((a) => /^-D(skipTests|maven\.test\.skip)/.test(a));
      const tests = has(/^(test|package|verify|install|deploy)$/);
      return checks(tests && !skipped, tests || has(/^(compile|test-compile)$/));
    }
    case "gradle":
    case "gradlew": {
      const tests = has(/(^|:)(test|check|build)$/);
      return checks(tests, tests || has(/(^|:)(assemble|classes|compile\w*)$/));
    }
    case "sbt":
      return checks(has(/\btest(Only|Quick)?\b/i), has(/\b(compile|test(Only|Quick)?)\b/i));
    case "make":
    case "just":
      if (has(/^deploy/)) return ["deploy"];
      return checks(has(/^(test|check)/), goals.length === 0 || has(/^(all|build|compile)$/));
    case "gh":
      if (sub === "pr" && goals[1] === "checks") return ["ci"];
      return sub === "pr" && goals[1] === "create" ? ["push"] : [];
    case "git": {
      const words = args[0] === "-C" ? args.slice(2) : args;
      return words[0] === "push" && !words.includes("--tags") ? ["push"] : [];
    }
    case "herdr-eng":
      return sub === "ship" ? ["push"] : [];
    case "systemctl":
      return /^(restart|reload|start)$/.test(sub) ? ["deploy"] : [];
    case "kubectl":
      return sub === "apply" || (sub === "rollout" && goals[1] === "restart") || (sub === "set" && goals[1] === "image")
        ? ["deploy"]
        : [];
    case "helm":
      return /^(install|upgrade)$/.test(sub) ? ["deploy"] : [];
    case "ansible-playbook":
      return args.includes("--check") ? [] : ["deploy"];
    case "docker":
      // A local `compose up` is a development database; on another host it is the service.
      if (sub === "stack") return goals[1] === "deploy" ? ["deploy"] : [];
      return call.host && sub === "compose" && has(/^up$/) ? ["deploy"] : [];
    case "scp":
    case "rsync":
      return DEPLOY_DIR.test(goals.at(-1) ?? "") ? ["deploy"] : [];
    default:
      return [];
  }
}

const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/g;

/** Can the line's exit code say something other than how `name` ended? */
function exitCodeHidden(line: string, name: string): boolean {
  const plain = stripShellData(line).replace(/\d?>&\d?|&>/g, " ");
  // Quoted text has no operators, unless the command itself is in there (`ssh host 'npm test; ls'`).
  const unquoted = plain.replace(QUOTED, "Q");
  const code = (unquoted.includes(name) ? unquoted : plain).trim();
  // `|| exit 1` and `|| false` keep a failure a failure.
  const fallbacks = [...code.matchAll(/\|\|\s*([^;&|\n]*)/g)].map((m) => m[1]?.trim() ?? "");
  if (fallbacks.some((f) => !/^(exit\s+([1-9]\d*|\$\?)|false|return\s+1)\b/.test(f))) return true;
  const rest = code.replace(/\|\|[^;&|\n]*/g, " ");
  if (rest.includes("|") && !/\bpipefail\b/.test(rest)) return true;
  if (/(^|[^&])&([^&]|$)/.test(rest)) return true;
  // A later command replaces the exit code, unless `set -e` stops before it.
  return /[;\n]\s*[^\s"']/.test(rest.slice(rest.lastIndexOf(name))) && !/\bset\s+-[a-z]*e/.test(rest);
}

/** What the tools print, per kind: one line often runs a build and the tests. */
const PRINTED: Partial<Record<Kind, { fail: RegExp; pass?: RegExp }>> = {
  build: {
    fail: /\berror TS\d+|^error(\[|:)|: error: |\bBUILD FAILURE\b|\bFound [1-9]\d* errors?\b/m,
    pass: /\bBUILD SUCCESS|\bFinished\b.*\bprofile\b|\bSuccess: no issues found|^0 errors\b/m,
  },
  test: {
    fail: /\b[1-9]\d*\s+(tests?\s+)?(failed|failing|failures?|errors?)\b|\bFailures: [1-9]|^(#|ℹ) fail [1-9]|^not ok\b|\bBUILD FAILURE\b|^(--- )?FAIL\b|test result: FAILED|\*\*\* FAILED \*\*\*/m,
    pass: /\b[1-9]\d*\s+(tests?\s+)?(passed|passing)\b|^(#|ℹ) fail 0$|\bBUILD SUCCESS|^ok\s+\S|test result: ok|^OK\b|\bAll tests passed\b/m,
  },
};

function outcomeOf(kind: Kind, hidden: boolean, isError: boolean, output: string): Outcome {
  if (!hidden) return isError ? "fail" : "pass";
  const printed = PRINTED[kind === "browser" ? "test" : kind];
  if (printed?.fail.test(output)) return "fail";
  if (printed?.pass?.test(output)) return "pass";
  // A type checker that found nothing prints nothing.
  return kind === "build" && !isError && /^\s*(\(no output\))?\s*$/.test(output) ? "pass" : "unknown";
}

/** The test runs, builds, pushes and deployments of one finished bash call. */
export function commandRuns(line: string, output: string, isError: boolean): CommandRun[] {
  return shellCalls(line).flatMap((call) =>
    kindsOf(call).flatMap((kind): CommandRun[] => {
      const outcome = outcomeOf(kind, exitCodeHidden(line, call.name), isError, output);
      if (kind === "push" || kind === "deploy") return outcome === "fail" ? [] : [{ kind, outcome }];
      // gh exits 8 while checks are pending.
      if (kind === "ci" && isError && /exited with code 8\b/.test(output)) return [{ kind, outcome: "unknown" }];
      return [{ kind, outcome }];
    }),
  );
}
