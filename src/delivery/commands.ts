/**
 * What a finished bash call was: a test run, a build, a push or a deployment, and how it ended.
 * Commands are read with the parser behind hints.ts, so `cat docs/deploy.md` or `grep pytest` is
 * neither. The exit code is only believed for the commands it speaks for (exitCode.ts); for
 * `npm test 2>&1 | tail -20` the printed summary decides, and without one the outcome is unknown.
 * When a chain of several commands fails, the summary also decides which one it was.
 */
import { posix } from "node:path";
import { type ShellCall, shellCalls } from "./hints.ts";

export type Outcome = "pass" | "fail" | "unknown";
export interface CommandRun {
  kind: "test" | "build" | "browser" | "ci" | "push" | "deploy";
  outcome: Outcome;
}
type Kind = CommandRun["kind"];

const ASKS_ONLY = /^(--(help|version|dry-run|check-only|collect-only|co|list|listTests|list-tests)|-h)$/;
const DEPLOY_DIR = /:\/(opt|srv|var\/www|usr\/local)\//;

/** Commands that run the command after them, and which of their options take a value. */
const WRAPPERS: Array<{ is: RegExp; run?: RegExp; values?: RegExp; operands?: number }> = [
  {
    is: /^(uv|poetry|pdm|hatch|pipenv|bundle|pipx)$/,
    run: /^(run|exec)$/,
    values: /^(-p|-C|--(extra|group|with|with-requirements|python|project|directory|package|env-file|spec))$/,
  },
  { is: /^(npx|bunx)$/, values: /^(-p|--package)$/ },
  { is: /^(pnpm|yarn|npm)$/, run: /^(exec|dlx|x)$/, values: /^--package$/ },
  { is: /^(xvfb-run|nice)$/, values: /^-[ns]$/ },
  { is: /^timeout$/, values: /^-[ks]$/, operands: 1 },
  {
    is: /^(docker|podman)$/,
    run: /^(exec|run)$/,
    values: /^(-[efpuvw]|--(env|env-file|user|workdir|file|volume|name|network|publish|mount|entrypoint|profile))$/,
    operands: 1,
  },
];

/** The words that are neither options nor their values. */
function operandsOf(args: string[], values: RegExp): string[] {
  return args.filter((a, i) => !a.startsWith("-") && !values.test(args[i - 1] ?? ""));
}

/** `uv run --frozen pytest`, `docker compose exec web pytest`: the command that really runs. */
function unwrapped(words: string[]): string[] {
  let w = words;
  for (let guard = 0; guard < 6; guard++) {
    const name = posix.basename(w[0] ?? "");
    const wrapper = WRAPPERS.find((x) => x.is.test(name));
    if (!wrapper) return w;
    let at = 1;
    const skipOptions = () => {
      while (w[at]?.startsWith("-")) at += wrapper.values?.test(w[at] ?? "") ? 2 : 1;
    };
    skipOptions();
    if (/^(docker|podman)$/.test(name) && w[at] === "compose") {
      at += 1;
      skipOptions();
    }
    if (wrapper.run) {
      if (!wrapper.run.test(w[at] ?? "")) return w;
      at += 1;
      skipOptions();
    }
    at += wrapper.operands ?? 0;
    if (w[at] === undefined) return w;
    w = w.slice(at);
  }
  return w;
}

const PACKAGE_MANAGER_VALUES = /^(--(prefix|dir|filter|workspace|cwd)|-[CF])$/;
/** Local databases and the like: starting one is not a deployment. */
const INFRASTRUCTURE = /^(postgres|mysql|maria|redis|mongo|docker|containerd|ssh|rabbitmq|elasticsearch|memcached)/;

function kindsOf(call: ShellCall): Kind[] {
  const [first = "", ...args] = unwrapped([call.name, ...call.args]);
  let name = posix.basename(first);
  if (args.some((a) => ASKS_ONLY.test(a))) return [];
  let goals = args.filter((a) => !a.startsWith("-"));
  if (/^(pnpm|yarn|npm|bun|go|make)$/.test(name)) {
    // `npm -w pkg test` names a workspace; for pnpm, -w is a plain flag.
    goals = operandsOf(args, name === "npm" ? /^(--(prefix|workspace)|-[Cw])$/ : PACKAGE_MANAGER_VALUES);
    if (name === "yarn" && goals[0] === "workspace") goals = goals.slice(2);
  }
  if (name === "cargo") goals = goals.filter((g) => !g.startsWith("+"));
  const sub = goals[0] ?? "";
  const has = (re: RegExp) => goals.some((g) => re.test(g));
  // `bash scripts/test.sh`, `./deploy.sh`
  if (/^(ba|z)?sh$/.test(name)) name = posix.basename(sub);
  if (/^deploy[\w-]*(\.sh)?$/.test(name)) return ["deploy"];
  if (/^(run[-_]?)?(all[-_]?)?tests?\.sh$/.test(name)) return ["test"];

  if (/^python[\d.]*$/.test(name)) name = "python";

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
    case "python": {
      const at = args.findIndex((a, i) => a === "-m" || (!a.startsWith("-") && !/^-[WX]$/.test(args[i - 1] ?? "")));
      const module = args[at] === "-m" ? args[at + 1] : undefined;
      return checks(
        /^(pytest|unittest|tox|nox)$/.test(module ?? "") || (/(^|\/)manage\.py$/.test(sub) && goals[1] === "test"),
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
    case "nx":
    case "turbo": {
      // `nx test app`, `nx run app:test`, `nx run-many -t test`, `turbo run test`
      return checks(has(/(^|:)test$/), has(/(^|:)(build|typecheck)$/));
    }
    case "hatch":
      return checks(sub === "test", false);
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
      return words[0] === "push" && !words.some((x) => /^(--tags|--delete|-d)$/.test(x)) ? ["push"] : [];
    }
    case "herdr-eng":
      return sub === "ship" ? ["push"] : [];
    case "systemctl":
      return /^(restart|reload|start)$/.test(sub) && goals.slice(1).some((g) => !INFRASTRUCTURE.test(g))
        ? ["deploy"]
        : [];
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

/** What the tools print, per kind: one line often runs a build and the tests. */
const PRINTED: Partial<Record<Kind, { fail: RegExp; pass: RegExp }>> = {
  build: {
    fail: /\berror TS\d+|^error(\[|:)|: error: |\bBUILD FAILURE\b|\bFound [1-9]\d* errors?\b/m,
    pass: /\bBUILD SUCCESS|\bFinished\b.{0,80}\bprofile\b|\bSuccess: no issues found|^0 errors\b/m,
  },
  test: {
    fail: /\b[1-9]\d*\s+(tests?\s+)?(failed|failing|failures?|errors?)\b|\bFailures: [1-9]|^(#|ℹ) fail [1-9]|^not ok\b|\bBUILD FAILURE\b|^(--- )?FAIL\b|test result: FAILED|\*\*\* FAILED \*\*\*/m,
    pass: /\b[1-9]\d*\s+(tests?\s+)?(passed|passing)\b|^(#|ℹ) fail 0$|\bBUILD SUCCESS|^ok\s+\S|test result: ok|^OK\b|\bAll tests passed\b/m,
  },
  push: { fail: /\[(remote )?rejected\]|^error: failed to push|^fatal: /m, pass: / -> |\bEverything up-to-date\b/ },
};
/** One passed test per line; its name may well say "reports 2 errors". */
const PASSED_TEST = /^\s*(✔|✓|√|ok \d+|--- PASS|# Subtest|▶).*$/gm;

function printed(kind: Kind, output: string): Outcome {
  const says = PRINTED[kind === "browser" ? "test" : kind];
  if (says?.fail.test(output.replace(PASSED_TEST, ""))) return "fail";
  return says?.pass.test(output) ? "pass" : "unknown";
}

/** Commands that prepare the next one; a failing chain is hardly ever theirs. */
const PREPARES = /^(cd|pushd|export|set|source|\.|echo|mkdir|sleep|true)?$/;

/** The test runs, builds, pushes and deployments of one finished bash call. */
export function commandRuns(line: string, output: string, isError: boolean): CommandRun[] {
  const calls = shellCalls(line);
  const alone = calls.filter((c) => c.exitShown && !PREPARES.test(c.name)).length === 1;
  const runs: CommandRun[] = [];
  /** A later command of the same `&&` chain ran, so the ones before it passed. */
  let laterRan = false;
  for (const call of calls.reverse()) {
    const kinds = kindsOf(call);
    let ran = false;
    for (const kind of kinds.reverse()) {
      let outcome = printed(kind, output);
      if (call.exitShown && !isError) outcome = "pass";
      else if (call.exitShown && alone) outcome = "fail";
      else if (call.exitShown && laterRan && outcome !== "fail") outcome = "pass";
      // A type checker that found nothing prints nothing.
      else if (kind === "build" && !isError && /^\s*(\(no output\))?\s*$/.test(output)) outcome = "pass";
      if (call.exitShown && outcome !== "unknown") ran = true;
      // gh exits 8 while checks are pending.
      if (kind === "ci" && isError && /exited with code 8\b/.test(output)) outcome = "unknown";
      // Of a failed line, only a push or deployment that shows itself counts.
      if ((kind === "push" || kind === "deploy") && (outcome === "fail" || (isError && outcome === "unknown")))
        continue;
      runs.unshift({ kind, outcome });
    }
    laterRan ||= ran;
  }
  return runs;
}
