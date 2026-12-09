/**
 * Regressions from the independent review of the delivery gate: each case is an input
 * that produced a wrong verdict in the first version.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyPrompt, requiredRoutes } from "../../src/delivery/classify.ts";
import { askedGrantedPermission, isCompletionClaim } from "../../src/delivery/gate.ts";
import { checkToolCall, remoteCommands } from "../../src/delivery/guards.ts";
import { isTestRun } from "../../src/delivery/register.ts";
import { routeOf, routeUrl } from "../../src/delivery/verifyWeb.ts";

const bash = (command: string) => checkToolCall("bash", { command }).map((f) => f.rule);

describe("completion claims need a completion predicate", () => {
  it("progress talk is not a claim", () => {
    for (const t of [
      "The bug is not fixed yet",
      "I fixed the typo in line 3, now looking at the parser",
      "Here is what is working and what is not",
      "The server is working on the request",
      "Done reading the logs, next I check the config",
      "Complete list of failing tests:",
      "Finished analyzing.",
      "It is not live yet.",
    ])
      assert.equal(isCompletionClaim(t), false, t);
  });
  it("completion statements are claims", () => {
    for (const t of [
      "🎉 DEPLOYMENT COMPLETE",
      "Deployment complete.",
      "The site is done.",
      "It is now live.",
      "Fixed.",
    ])
      assert.equal(isCompletionClaim(t), true, t);
  });
});

describe("only re-asking for an action the operator already requested is flagged", () => {
  const prompt = "Implement the platform and deploy it";
  it("flags asking to do the requested action", () => {
    assert.equal(askedGrantedPermission("Code is ready. Would you like me to deploy it now?", prompt), true);
  });
  it("choices and destructive actions are fair questions", () => {
    assert.equal(askedGrantedPermission("Would you like me to use Postgres or SQLite?", prompt), false);
    assert.equal(askedGrantedPermission("Do you want me to drop the production database table?", prompt), false);
    assert.equal(askedGrantedPermission("Should I deploy it now?", "fix the parser bug"), false);
  });
});

describe("classification is narrow", () => {
  it("questions, tokens and negated deploys are not deliveries", () => {
    for (const t of [
      "what port is the server on?",
      "why does the build fail for the app?",
      "Create an API token for CI",
      "don't deploy yet, just review the diff",
    ])
      assert.equal(classifyPrompt(t).delivery, false, t);
  });
  it("imperative build and deploy asks are", () => {
    assert.equal(classifyPrompt("ok deploy please").delivery, true);
    assert.equal(classifyPrompt("please implement the MCP server for minix").delivery, true);
    assert.equal(classifyPrompt("build a dashboard for the QC data").web, true);
  });
  it("routes come only from page/route context; directories and slash commands are not routes", () => {
    assert.deepEqual(
      requiredRoutes("models in /data/models, cache in /workspace/cache, then run /compact for the ui"),
      [],
    );
    assert.deepEqual(requiredRoutes("The site needs pages /compare and /batch."), ["/compare", "/batch"]);
  });
});

describe("guards: incident forms caught, ordinary work allowed", () => {
  it("catches the reversed heredoc and remote writes", () => {
    assert.deepEqual(bash(`cat <<'EOF' > src/denoise.py\n"""Stub denoise module"""\nEOF`), ["DG-STUB"]);
    assert.deepEqual(bash(`ssh prod 'cat << "EOF" > /opt/svc/denoise/core.py\nx = 1\nEOF'`), ["DG-PROD-EDIT"]);
    assert.deepEqual(bash(`ssh prod "echo 'x=1' > /opt/svc/mod.py"`), ["DG-PROD-EDIT"]);
    assert.deepEqual(bash("grep -vi mcp requirements.txt > r2.txt"), ["DG-DEP-STRIP"]);
    assert.deepEqual(bash("sed -i.bak '/mcp/d' requirements.txt"), ["DG-DEP-STRIP"]);
  });
  it("allows local edits next to an ssh restart, comment filters, quoted mentions and docs reports", () => {
    assert.deepEqual(bash("sed -i 's/x/y/' src/foo.py && ssh prod sudo systemctl restart svc"), []);
    assert.deepEqual(bash("grep -v '^#' requirements.txt > /tmp/reqs.txt"), []);
    assert.deepEqual(bash(`echo "Run: git config user.email you@x" >> CONTRIBUTING.md`), []);
    assert.deepEqual(checkToolCall("write", { path: "docs/PROJECT_STATUS.md", content: "x" }), []);
    assert.deepEqual(checkToolCall("write", { path: "analysis/final_report.md", content: "x" }), []);
    assert.deepEqual(
      checkToolCall("write", { path: "src/testing/fake_store.go", content: "// fake store implementation" }),
      [],
    );
    assert.deepEqual(checkToolCall("write", { path: "web/Button.stories.tsx", content: "// mock data for now" }), []);
  });
  it("extracts only the remote part of an ssh command", () => {
    assert.deepEqual(remoteCommands("make && ssh -p 2222 prod 'systemctl restart svc' && echo ok"), [
      "systemctl restart svc",
    ]);
  });
});

describe("test evidence", () => {
  it("counts real runs only", () => {
    assert.equal(isTestRun("npm test"), true);
    assert.equal(isTestRun("cd svc && uv run pytest -q"), true);
    assert.equal(isTestRun("set -o pipefail; pytest | tail -5"), true);
    assert.equal(isTestRun("python3 -m unittest discover"), true);
    assert.equal(isTestRun("npm test || exit 1"), true);
    for (const c of [
      "pip install pytest",
      "cat pytest.ini",
      "pytest --collect-only",
      "npm test || true",
      "pytest | tail",
    ])
      assert.equal(isTestRun(c), false, c);
  });
});

describe("web routes resolve under the start URL", () => {
  it("maps routes for an app mounted under a path", () => {
    assert.equal(routeUrl("http://h/app/", "/about"), "http://h/app/about");
    assert.equal(routeUrl("http://h/app", "/about"), "http://h/app/about");
    assert.equal(routeUrl("http://h:8765", "/about"), "http://h:8765/about");
    assert.equal(routeOf("http://h/app/", "http://h/app/about/"), "/about");
    assert.equal(routeOf("http://h:8765", "http://h:8765/"), "/");
  });
});
