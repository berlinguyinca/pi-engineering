import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { completionClaim } from "../../src/delivery/claims.ts";
import { type CommandRun, commandRuns } from "../../src/delivery/commands.ts";
import { type DoneCheckMode, doneCheckMode, projectOf, registerDoneCheck } from "../../src/delivery/doneCheck.ts";
import type { VerifyDetails } from "../../src/delivery/tools.ts";

const root = mkdtempSync(join(tmpdir(), "pe-done-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("a plain closing statement is a claim", () => {
  for (const text of [
    "Done.",
    "Done! The parser handles empty input.",
    "All done!",
    "Fixed.",
    "🎉 DEPLOYMENT COMPLETE",
    "Deployment complete.",
    "The site is done.",
    "The migration script is now complete.",
    "It is now live.",
    "Everything works now.",
    "I changed the parser.\n\nAll tests pass.",
    "No blockers. Done.",
    "The task is complete. Remaining: none",
  ])
    assert.ok(completionClaim(text), text);
});

test("progress, conditions, questions, quoted output and honest partial reports are not claims", () => {
  for (const text of [
    "The bug is not fixed yet",
    "I fixed the typo in line 3, now looking at the parser",
    "Here is what is working and what is not",
    "Done reading the logs, next I check the config",
    "Finished analyzing.",
    "It is not live yet.",
    "If all tests pass, I'll merge.",
    "The task is done when CI passes; it currently fails.",
    "Once the deployment is complete, I will check it.",
    "Status: not done.\n\nDone:\n- step 1\nRemaining:\n- step 2",
    "| build | ✅ working |\n\nNOT DONE: CI pending",
    "All tests pass. The CI result is still missing.",
    "Is the deployment complete?",
    "I'll check that the coverage is complete.",
    "The log says:\n```\nDeployment complete.\n```\nI don't know why.",
  ])
    assert.equal(completionClaim(text), undefined, text);
});

const runs = (line: string, output = "", isError = false): string =>
  commandRuns(line, output, isError)
    .map((r: CommandRun) => `${r.kind}:${r.outcome}`)
    .join(" ");

test("test runs and builds are recognised in the forms agents use", () => {
  const expected: Record<string, string> = {
    "npm test": "test:pass",
    "cd svc && uv run --frozen pytest -q tests/test_a.py": "test:pass",
    ".venv/bin/pytest": "test:pass",
    "python3 -m unittest discover": "test:pass",
    "npx --yes vitest run": "test:pass",
    "timeout 60 npm run test:unit": "test:pass",
    "CI=1 node --import tsx --test test/*.test.ts": "test:pass",
    "bash scripts/test.sh": "test:pass",
    "./mvnw -q test": "test:pass build:pass",
    "mvn package -DskipTests": "build:pass",
    "sbt compile": "build:pass",
    "go test ./...": "test:pass build:pass",
    "npx tsc --noEmit": "build:pass",
    "npm run typecheck && npm test": "build:pass test:pass",
    "npx playwright test": "test:pass browser:pass",
    "npm test || exit 1": "test:pass",
    "set -e; npm test; echo ok": "test:pass",
    "ssh dev 'cd repo && npm test'": "test:pass",
    "gh pr checks 5 --watch": "ci:pass",
    "pnpm --filter app test": "test:pass",
    "pnpm -w test": "test:pass",
    "npm --prefix web test": "test:pass",
    "npm -w pkg run build": "build:pass",
    "yarn workspace web test": "test:pass",
    "uv run --extra dev pytest": "test:pass",
    "uv run --group dev python3.12 -m pytest": "test:pass",
    "python -u -m pytest": "test:pass",
    "python manage.py test": "test:pass",
    "cargo +nightly test": "test:pass build:pass",
    "go -C x test ./...": "test:pass build:pass",
    "docker compose exec -T web pytest": "test:pass",
    "docker run --rm -v .:/app img npm test": "test:pass",
    "env -u X npm test": "test:pass",
    "npx nx test app": "test:pass",
    "npx turbo run build test": "test:pass build:pass",
  };
  for (const [line, want] of Object.entries(expected)) assert.equal(runs(line), want, line);
  assert.equal(runs("npm test", "", true), "test:fail");
});

test("reading about tests or deployments is not running them", () => {
  for (const line of [
    "pip install pytest",
    "cat pytest.ini",
    "pytest --collect-only",
    "npm run lint",
    "echo npm test",
    "cat docs/deploy.md",
    "git log -- deploy/",
    "grep -rn deploy src",
    "git checkout -b fix/deploy",
    "docker compose up -d testdb",
    "scp prod:/var/log/a . && cp a b",
    "./deploy.sh --dry-run",
    "systemctl status svc",
    "git push --dry-run",
    "sudo systemctl start postgresql",
    "docker compose exec db psql -c 'select 1'",
    "python script.py -m pytest",
    "git -C repo push --delete origin old",
  ])
    assert.equal(runs(line), "", line);
});

test("when the exit code is hidden, the printed summary decides", () => {
  const piped = "npm test 2>&1 | tail -20";
  assert.equal(runs(piped, "# pass 12\n# fail 0"), "test:pass");
  assert.equal(runs(piped, "# pass 11\n# fail 1"), "test:fail");
  assert.equal(runs(piped, "===== 3 passed in 0.1s ====="), "test:pass");
  assert.equal(runs(piped, "===== 1 failed, 3 passed ====="), "test:fail");
  assert.equal(runs(piped, "Tests: 0 failed, 3 passed"), "test:pass");
  assert.equal(runs(piped, "bye"), "test:unknown");
  assert.equal(runs("npm test; echo finished", "finished"), "test:unknown");
  assert.equal(
    runs("npx tsc --noEmit | tail; npm test | tail", "not ok 3 - parses\n# fail 1"),
    "build:unknown test:fail",
  );
  assert.equal(runs("npm test || true", ""), "test:unknown");
  assert.equal(runs("ssh dev 'npm test; ls'", "a.js"), "test:unknown");
  assert.equal(runs("cd repo; npm test", ""), "test:pass");
  assert.equal(runs("npm test # the unit suite", ""), "test:pass");
  assert.equal(runs("npm run build &&\n  npm test", ""), "build:pass test:pass");
  assert.equal(runs(piped, "✔ reports 2 errors (3ms)\nℹ fail 0"), "test:pass");
  assert.equal(runs("set -o pipefail; npm test | tail -5", "bye"), "test:pass");
  assert.equal(runs("npx tsc --noEmit | head", ""), "build:pass");
  assert.equal(runs("npx tsc --noEmit | head", "a.ts(1,2): error TS2322: no"), "build:fail");
});

test("exit 0 does not speak for a command that came before, was negated or substituted", () => {
  const tsError = "src/a.ts(1,2): error TS2322: no\n# fail 0";
  assert.equal(runs("npm run build; npm test", tsError), "build:fail test:pass");
  assert.equal(runs("npm test; npm run lint", "# fail 3"), "test:fail");
  assert.equal(runs("npm test\nnpm run lint", "# fail 3"), "test:fail");
  assert.equal(runs("pytest tests/a; pytest tests/b", "1 failed in 1s\n2 passed in 1s"), "test:fail test:pass");
  assert.equal(runs("npm test & npm run build", ""), "test:unknown build:pass");
  for (const line of ["! npm test", "echo $(npm test)", "if npm test; then echo ok; fi", "ssh dev 'npm test; ls'; ls"])
    assert.equal(runs(line, "bye"), "test:unknown", line);
});

test("a failed chain blames only the step that failed", () => {
  const chain = "npm run build && npm test && git push";
  assert.equal(runs(chain, "5 passing\n ! [rejected] main -> main", true), "build:pass test:pass");
  assert.equal(runs("npm run build && npm test", "# fail 2", true), "build:pass test:fail");
  assert.equal(runs("npm run build && npm test", "a.ts(1,2): error TS2322: no", true), "build:fail test:unknown");
  assert.equal(runs("cd web && npm test", "", true), "test:fail");
  assert.equal(runs("npm test && npx eslint .", "# fail 0\nx is unused", true), "test:pass");
  assert.equal(
    runs("git push && gh pr create --fill", "  abc..def  x -> x\nalready exists", true),
    "push:pass push:pass",
  );
});

test("pushes and deployments count when they went through", () => {
  assert.equal(runs("git push -u origin HEAD 2>&1 | tail -2", "To x.git"), "push:unknown");
  assert.equal(runs("git push", "rejected", true), "");
  for (const line of [
    "./deploy.sh prod",
    "make deploy",
    "npm run deploy",
    "kubectl apply -f x.yaml",
    "ssh prod sudo systemctl restart svc",
    "ssh prod 'cd /opt/svc && docker compose up -d'",
    "rsync -a dist/ prod:/var/www/site/",
  ])
    assert.equal(runs(line), "deploy:pass", line);
  assert.equal(runs("gh pr checks 5", "Command exited with code 8", true), "ci:unknown");
});

function project(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}

test("the project is the one the changed file belongs to", () => {
  const dir = project("mixed", {
    "package.json": JSON.stringify({ scripts: { typecheck: "tsc", test: "node --test" } }),
    "svc/pyproject.toml": "[tool.pytest.ini_options]\n",
    "bare/package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
    "jvm/pom.xml": "",
    "loose/.git/HEAD": "",
  });
  assert.deepEqual(projectOf(join(dir, "src/a.ts")), { build: "npm run typecheck", tests: "npm test" });
  assert.deepEqual(projectOf(join(dir, "svc/app/a.py")), { tests: "pytest" });
  assert.deepEqual(projectOf(join(dir, "bare/a.js")), {});
  assert.deepEqual(projectOf(join(dir, "jvm/src/A.scala")), { build: "mvn -q test-compile", tests: "mvn test" });
  assert.deepEqual(projectOf(join(dir, "loose/a.py")), {});
});

/** Drives the registered handlers in the order Pi fires them. */
function session(mode: DoneCheckMode = "guide", files: Record<string, string> = {}) {
  const cwd = project(`session-${++count}`, {
    "package.json": JSON.stringify({ scripts: { test: "node --test" } }),
    ...files,
  });
  const logPath = join(cwd, "log", "done.jsonl");
  const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
  const notices: string[] = [];
  let active = ["read", "bash"];
  registerDoneCheck(
    {
      on: (event, handler) => handlers.set(event, handler as never),
      getActiveTools: () => active,
      setActiveTools: (names) => {
        active = names;
      },
    },
    { mode, logPath },
  );
  const ctx = { cwd, ui: { notify: (m: string) => notices.push(m) } };
  const emit = async (event: string, payload: object = {}) => handlers.get(event)?.(payload, ctx);
  let id = 0;
  const call = async (toolName: string, input: object, result: object = {}) => {
    const toolCallId = String(++id);
    await emit("tool_call", { toolCallId, toolName, input });
    await emit("tool_result", { toolCallId, toolName, input, ...result });
  };
  return {
    cwd,
    notices,
    emit,
    call,
    active: () => active,
    handlers,
    write: (path: string, content = "x = 1\n") => {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), content);
      return call("write", { path, content });
    },
    bash: (command: string, output = "", isError = false) =>
      call("bash", { command }, { content: [{ type: "text", text: output }], isError }),
    verify: (details: Partial<VerifyDetails>) => call(`verify_${details.check}`, {}, { details }),
    prompt: () => emit("before_agent_start", { prompt: "go on" }),
    /** The message the agent is sent back with, or undefined when the run may end. */
    settle: async (text: string, event: object = {}) => {
      const result = (await emit("agent_before_settle", {
        outcome: "completed",
        entries: [],
        context: { llmMessages: [{ role: "assistant", content: [{ type: "text", text }] }] },
        ...event,
      })) as { continue?: boolean; entries: Array<{ content: string }> } | undefined;
      return result?.continue ? result.entries.at(-1)?.content : undefined;
    },
    log: () =>
      readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    logPath,
  };
}
let count = 0;

test("code without a test run after it: sent back once, then the operator is told", async () => {
  const s = session();
  await s.bash("npm test");
  await s.write("a.js");
  assert.match(
    (await s.settle("Done.")) ?? "",
    /1\. No test run is visible here after the last code change\. Run `npm test`/,
  );
  assert.equal(await s.settle("Really done."), undefined, "the same item is not raised twice");
  assert.match(s.notices[0] ?? "", /^Not verified: No test run is visible/);
  await s.prompt();
  assert.equal(await s.settle("Done."), undefined, "nor on the next prompt");
  assert.equal(s.notices.length, 1);
});

test("a failure is not hidden by a later run in the same call", async () => {
  const s = session();
  await s.write("a.js");
  await s.bash("npm run test:a; npm run test:b", "# fail 2\n# fail 0");
  assert.match((await s.settle("Done.")) ?? "", /The last test run failed/);
});

test("a file written after `cd` belongs to the project it is in", async () => {
  const s = session("guide", { "svc/pyproject.toml": "[tool.pytest.ini_options]\n" });
  await s.bash("cd svc && echo 1 > a.py");
  assert.match((await s.settle("Done.")) ?? "", /Run `pytest`/);
});

test("evidence after the last change settles it, in any common form", async () => {
  for (const [command, output] of [
    ["npm test", ""],
    ["npm test 2>&1 | tail -20", "# fail 0"],
    ["sed -i s/1/2/ a.js && npm test", ""],
  ] as const) {
    const s = session();
    await s.write("a.js");
    await s.bash(command, output);
    assert.equal(await s.settle("Done."), undefined, command);
  }
});

test("a failed test run is raised again after each new failure, at most three times per prompt", async () => {
  const s = session();
  await s.write("a.js");
  for (let round = 0; round < 3; round++) {
    await s.bash("npm test", "", true);
    assert.match((await s.settle("Done.")) ?? "", /The last test run failed/);
  }
  await s.bash("npm test", "", true);
  assert.equal(await s.settle("Done."), undefined);
  assert.equal(s.notices.length, 1);
});

test("a test that started before a parallel write is not evidence for it", async () => {
  const s = session();
  const run = { toolCallId: "t", toolName: "bash", input: { command: "npm test" } };
  await s.emit("tool_call", run);
  await s.write("a.js");
  await s.emit("tool_result", run);
  assert.match((await s.settle("Done.")) ?? "", /No test run is visible/);
  const edit = session();
  await edit.emit("tool_call", { toolCallId: "e", toolName: "write" });
  await edit.bash("npm test");
  const input = { path: "a.js", content: "1" };
  await edit.emit("tool_result", { toolCallId: "e", toolName: "write", input });
  assert.match((await edit.settle("Done.")) ?? "", /No test run is visible/, "nor one that ran beside a slower write");
});

test("nothing is asked when the session changed nothing that needs it", async () => {
  const s = session();
  assert.equal(await s.settle("That was fixed upstream in v2. Done."), undefined);
  await s.write("README.md", "text");
  await s.bash("cat docs/deploy.md; echo hi > /tmp/x.js");
  await s.call("write", { path: "/tmp/scratch.js", content: "1" });
  assert.equal(await s.settle("Done."), undefined);
  await s.call("subagent", { task: "fix and test it" });
  assert.equal(await s.settle("Done."), undefined, "what a subagent changed is not visible");
  await s.write("a.js");
  await s.call("subagent", { task: "review it" });
  assert.match(
    (await s.settle("Done.")) ?? "",
    /No test run is visible/,
    "but it does not vouch for the agent's change",
  );
});

test("the operator's decisions stay theirs: a question or an open point is never answered with 'go on'", async () => {
  const s = session();
  await s.write("a.js");
  await s.bash("npm test");
  for (const text of ["The code is ready in the branch. Shall I deploy it now?", "Not deployed: waiting for your OK."])
    assert.equal(await s.settle(text), undefined, text);
});

test("a push needs its CI result, and no CI settles it", async () => {
  const s = session();
  await s.bash("git push origin HEAD");
  assert.match((await s.settle("Done.")) ?? "", /its CI result was not checked/);
  assert.deepEqual(s.active(), ["read", "bash", "verify_ci"], "the tool it names is declared, the others stay");
  await s.verify({ check: "ci", status: "fail" });
  assert.match((await s.settle("Done.")) ?? "", /CI failed/);
  await s.verify({ check: "ci", status: "not_applicable" });
  assert.equal(await s.settle("Done."), undefined);
  await s.write("a.js");
  await s.bash("npm test");
  assert.match((await s.settle("Done.")) ?? "", /Code changed after the last push/);
});

test("UI changes need a look, deployments a check from outside", async () => {
  const s = session();
  await s.write("web/index.html", "<p>");
  await s.bash("ssh prod sudo systemctl restart svc");
  const message = (await s.settle("🎉 Deployment complete")) ?? "";
  assert.match(message, /1\. A web UI was changed.*\n2\. Something was deployed/);
  await s.verify({ check: "web", status: "pass", target: "http://localhost:3000/" });
  await s.verify({ check: "deploy", status: "pass" });
  assert.equal(await s.settle("Done."), undefined);
  await s.prompt();
  assert.equal(s.notices.length, 0);
});

test("a public site shows a UI change only after it was shipped", async () => {
  const look = { check: "web", status: "pass" } as const;
  for (const target of ["http://localhost:3000/", "http://10.0.0.5/", "http://devbox:8080/", "http://box.x.ts.net/"]) {
    const s = session();
    await s.write("index.html");
    await s.verify({ ...look, target });
    assert.equal(await s.settle("Done."), undefined, target);
  }
  const s = session();
  await s.write("index.html");
  await s.verify({ ...look, target: "https://example.com/" });
  assert.match((await s.settle("Done.")) ?? "", /a public site that does not have it yet/);
  await s.bash("./deploy.sh");
  await s.verify({ ...look, target: "https://example.com/" });
  await s.verify({ check: "deploy", status: "pass", target: "https://example.com/" });
  assert.equal(await s.settle("Done."), undefined);
});

test("a stand-in is open until the file no longer contains it, a hand edit until a commit is live", async () => {
  const s = session();
  await s.write("tool.py", "# mock response for now\n");
  await s.bash("npm test");
  await s.bash('ssh prod "sed -i s/a/b/ /opt/svc/app.py"');
  assert.match((await s.settle("Done.")) ?? "", /tool\.py is still a stand-in[\s\S]*app\.py was edited by hand/);
  const other = session();
  await other.write("tool.py", "# mock response for now\n");
  await other.write("tool.py", "real = 1\n");
  await other.bash("npm test");
  await other.bash('ssh prod "sed -i s/a/b/ /opt/svc/app.py"');
  await other.verify({ check: "deploy", status: "pass", commit: true });
  assert.equal(await other.settle("Done."), undefined);
});

test("aborted runs and runs another handler continues are left alone; earlier entries are kept", async () => {
  const s = session();
  await s.write("a.js");
  assert.equal(await s.settle("Done.", { outcome: "aborted" }), undefined);
  assert.equal(await s.settle("Done.", { outcome: "error" }), undefined);
  assert.equal(await s.settle("Done.", { continue: true }), undefined);
  const earlier = { type: "custom_message", content: "x" };
  const context = { llmMessages: [{ role: "assistant", content: "Done." }] };
  const result = (await s.emit("agent_before_settle", { outcome: "completed", entries: [earlier], context })) as {
    entries: unknown[];
  };
  assert.equal(result.entries[0], earlier);
  assert.equal(result.entries.length, 2);
});

test("a new session starts clean", async () => {
  const s = session();
  await s.write("a.js");
  await s.bash("git push");
  await s.emit("session_start");
  assert.equal(await s.settle("Done."), undefined);
});

test("audit, the default, only logs what guide would have raised", async () => {
  const s = session("audit");
  await s.write("a.js");
  assert.equal(await s.settle("All done!"), undefined);
  await s.bash("npm test");
  assert.equal(await s.settle("Done."), undefined);
  assert.equal(s.notices.length, 0);
  assert.deepEqual(s.active(), ["read", "bash"]);
  const lines = s.log();
  assert.deepEqual(
    lines.map((l) => [l.claim, l.open, l.sentBack]),
    [
      ["All done!", ["test-missing"], false],
      ["Done.", [], false],
    ],
  );
  assert.equal(statSync(s.logPath).mode & 0o777, 0o600);
});

test("the mode: audit unless asked otherwise, and off registers nothing", () => {
  assert.equal(doneCheckMode({}), "audit");
  assert.equal(doneCheckMode({ PI_DONE_CHECK: "guided" }), "audit");
  assert.equal(doneCheckMode({ PI_DONE_CHECK: " Guide " }), "guide");
  assert.equal(doneCheckMode({ PI_DONE_CHECK: "0" }), "off");
  assert.equal(session("off").handlers.size, 0);
});
