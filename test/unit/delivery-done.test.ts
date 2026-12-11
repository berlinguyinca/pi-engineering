/**
 * "Done" means, after the last change: it compiles, all local tests pass and, when the
 * work was pushed, CI passes.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { classifyPrompt } from "../../src/delivery/classify.ts";
import { DeliveryState, evaluateSettle } from "../../src/delivery/gate.ts";
import { detectProject } from "../../src/delivery/project.ts";
import { isBuildRun } from "../../src/delivery/register.ts";
import { formatCiReport, verifyCi } from "../../src/delivery/verifyCi.ts";

function tsProject(): DeliveryState {
  const s = new DeliveryState();
  s.onPrompt(classifyPrompt("please implement the MCP server for minix"), "please implement the MCP server for minix");
  s.project = { build: true, tests: true, buildHint: "npm run typecheck", testHint: "npm test" };
  s.recordMutation(s.nextSeq(), { code: true });
  return s;
}

describe("done = compiles + local tests pass (+ CI when pushed), after the last change", () => {
  it("needs a build and a test run after the last code change", () => {
    const s = tsProject();
    const v = evaluateSettle(s, "Done.");
    assert.equal(v.pass, false);
    assert.match(v.next.join("\n"), /npm run typecheck/);
    assert.match(v.next.join("\n"), /npm test/);
    s.recordCheck({ kind: "build", seq: s.nextSeq(), ok: true, summary: "tsc passed" });
    s.recordCheck({ kind: "test", seq: s.nextSeq(), ok: true, summary: "npm test passed" });
    assert.equal(evaluateSettle(s, "Done.").pass, true);
  });

  it("the latest test run counts, not the best one", () => {
    const s = tsProject();
    s.recordCheck({ kind: "build", seq: s.nextSeq(), ok: true, summary: "ok" });
    s.recordCheck({ kind: "test", seq: s.nextSeq(), ok: true, summary: "subset passed" });
    s.recordCheck({ kind: "test", seq: s.nextSeq(), ok: false, summary: "npm test failed" });
    const v = evaluateSettle(s, "All done!");
    assert.equal(v.pass, false);
    assert.ok(v.problems.some((p) => p.includes("local tests fail")));
  });

  it("a failing build holds completion", () => {
    const s = tsProject();
    s.recordCheck({ kind: "build", seq: s.nextSeq(), ok: false, summary: "tsc: 3 errors" });
    s.recordCheck({ kind: "test", seq: s.nextSeq(), ok: true, summary: "ok" });
    assert.ok(evaluateSettle(s, "Done.").problems.some((p) => p.includes("tsc: 3 errors")));
  });

  it("pushed work needs green CI after the push, and no unpushed code after it", () => {
    const s = tsProject();
    s.recordCheck({ kind: "build", seq: s.nextSeq(), ok: true, summary: "ok" });
    s.recordCheck({ kind: "test", seq: s.nextSeq(), ok: true, summary: "ok" });
    s.recordPush(s.nextSeq());
    assert.ok(evaluateSettle(s, "Done.").problems.some((p) => p.includes("CI was not checked")));
    s.recordCheck({ kind: "ci", seq: s.nextSeq(), ok: false, summary: "not passing: ci/woodpecker/pr/ci" });
    assert.ok(evaluateSettle(s, "Done.").problems.some((p) => p.includes("CI is not green")));
    s.recordCheck({ kind: "ci", seq: s.nextSeq(), ok: true, summary: "2 check(s) passed" });
    assert.equal(evaluateSettle(s, "Done.").pass, true);
    s.recordMutation(s.nextSeq(), { code: true });
    s.recordCheck({ kind: "build", seq: s.nextSeq(), ok: true, summary: "ok" });
    s.recordCheck({ kind: "test", seq: s.nextSeq(), ok: true, summary: "ok" });
    assert.ok(evaluateSettle(s, "Done.").problems.some((p) => p.includes("after your last push")));
  });

  it("a hand-edited deployed tree holds completion until a deployed commit is verified", () => {
    const s = tsProject();
    s.recordProdEdit(s.nextSeq(), { rule: "DG-PROD-EDIT", reason: "r", evidence: "sed -i" });
    s.recordCheck({ kind: "build", seq: s.nextSeq(), ok: true, summary: "ok" });
    s.recordCheck({ kind: "test", seq: s.nextSeq(), ok: true, summary: "ok" });
    assert.ok(evaluateSettle(s, "Done.").problems.some((p) => p.includes("edited by hand")));
    s.recordCheck({ kind: "deploy", seq: s.nextSeq(), ok: true, summary: "ok", commit: true });
    assert.equal(evaluateSettle(s, "Done.").pass, true);
  });
});

describe("build detection", () => {
  it("recognises compile steps and compiled-language test runs", () => {
    for (const c of [
      "npm run typecheck",
      "npx tsc --noEmit",
      "cargo build --release",
      "go test ./...",
      "mvn -q verify",
      "sbt compile",
    ])
      assert.equal(isBuildRun(c), true, c);
    for (const c of ["npm run lint", "cat tsconfig.json", "npm run build || true", "echo cargo build"])
      assert.equal(isBuildRun(c), false, c);
  });
});

describe("project profile is read from the files", () => {
  const dirs: string[] = [];
  after(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });
  const dir = async (files: Record<string, string>) => {
    const d = await mkdtemp(join(tmpdir(), "pi-delivery-proj-"));
    dirs.push(d);
    for (const [f, c] of Object.entries(files)) {
      await mkdir(join(d, f, ".."), { recursive: true });
      await writeFile(join(d, f), c);
    }
    return d;
  };
  it("node, rust, python and plain directories", async () => {
    const node = detectProject(
      await dir({
        "package.json": JSON.stringify({ scripts: { typecheck: "tsc", test: "node --test" } }),
        "tsconfig.json": "{}",
      }),
    );
    assert.deepEqual([node.build, node.tests, node.buildHint], [true, true, "npm run typecheck"]);
    assert.deepEqual(detectProject(await dir({ "Cargo.toml": "" })).build, true);
    const py = detectProject(await dir({ "pyproject.toml": "[tool.pytest.ini_options]\n" }));
    assert.deepEqual([py.build, py.tests], [false, true]);
    assert.deepEqual(detectProject(await dir({ "index.html": "<p>x</p>" })), { build: false, tests: false });
  });
});

describe("verify_ci outside a pull request", () => {
  it("is a failed check with a reason, never a pass", async () => {
    const d = await mkdtemp(join(tmpdir(), "pi-delivery-ci-"));
    try {
      const r = await verifyCi({ cwd: d, timeoutMs: 5_000 });
      assert.equal(r.ok, false);
      assert.ok(r.error && r.error.length > 0);
      assert.match(formatCiReport(r), /^verify_ci FAIL/);
      assert.equal((await verifyCi({ cwd: d, pr: "1; rm -rf x" })).error?.startsWith("invalid pr"), true);
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });
  it("reports each check", () => {
    const out = formatCiReport({
      ok: false,
      target: "781",
      waitedMs: 0,
      checks: [
        { name: "ci/woodpecker/pr/ci", bucket: "fail", state: "FAILURE", link: "https://ci/x" },
        { name: "GitGuardian", bucket: "pass", state: "SUCCESS" },
      ],
    });
    assert.match(out, /fail\s+ci\/woodpecker\/pr\/ci/);
    assert.match(out, /fix the cause in the code, push, and call verify_ci again/);
  });
});
