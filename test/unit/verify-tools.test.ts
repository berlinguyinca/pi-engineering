/** verify_deploy, verify_stubs and verify_ci against loopback servers, `sh`, `grep` and a scripted `gh`. */
import assert from "node:assert/strict";
import { rm, symlink } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { stubMarker } from "../../src/delivery/standin.ts";
import { formatStubReport, scanStubs } from "../../src/delivery/stubScan.ts";
import { type VerifyDetails, buildVerifyTools } from "../../src/delivery/tools.ts";
import { formatCiReport, verifyCi } from "../../src/delivery/verifyCi.ts";
import { verifyDeploy } from "../../src/delivery/verifyDeploy.ts";
import { brokenSite, calls, fakeGh, files, serve, work } from "../support/verifyFixtures.ts";

test("verify_deploy fails a plain-http service that calls itself a stub and lacks a route and the commit", async () => {
  const r = await verifyDeploy({ url: await brokenSite(), routes: ["/compare"], expectCommit: "abcdef1234" });
  const ok = Object.fromEntries(r.checks.map((c) => [c.name, c.ok]));
  assert.equal(r.ok, false);
  assert.deepEqual(ok, {
    dns: true,
    tls: false,
    "GET /healthz": true,
    "GET /": true,
    "GET /compare": false,
    "no-stub": false,
    commit: false,
  });
  assert.equal((await verifyDeploy({ url: "not a url" })).checks[0]?.name, "url");
});

test("verify_deploy passes an internal service that reports the commit", async () => {
  const url = await serve({ "/": { body: "home" }, "/healthz": { body: '{"commit":"abcdef1234567"}' } });
  const r = await verifyDeploy({ url, internal: true, expectCommit: "abcdef1234" });
  assert.equal(r.ok, true, JSON.stringify(r.checks));
});

test("verify_stubs reports self-described stand-ins, and leaves out tests, test doubles and marked files", async () => {
  const root = await files("tests/repo", {
    "pkg/denoise.py": '"""Stub denoise module for Python 3.9"""\ndef denoise(mz):\n    return mz\n',
    "pkg/engine.py":
      "from unittest import mock\n\ndummy = 1  # module\n# remove the stub implementation; use the real one\n",
    "pkg/scanner.ts": "// pi-delivery: allow-stub-text\n\n// finds a stub module\n",
    "tests/test_x.py": '"""Stub module for this test only"""\n',
    "mocks/server.ts": "// mock service for tests\n",
    "node_modules/x/index.js": "// mock implementation\n",
  });
  const r = await scanStubs({ path: root });
  assert.deepEqual(
    r.hits.map((h) => `${h.file}:${h.line}`),
    ["pkg/denoise.py:1"],
    "a scanned directory that itself lies under tests/ is still scanned",
  );
  assert.match(formatStubReport(r), /pkg\/denoise\.py:1/);
  await rm(join(root, "pkg/denoise.py"));
  assert.equal((await scanStubs({ path: root })).ok, true);
});

test("verify_stubs never reports a clean scan of something it could not read, and refuses option-like hosts", async () => {
  const missing = await scanStubs({ path: join(work, "no-such-dir") });
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /no-such-dir/);
  for (const host of ["-oProxyCommand=touch /x", "-v", ""])
    assert.match((await scanStubs({ path: "/opt", host })).error ?? "", /invalid host/, host);
});

test("this repository's own source, which talks about stubs a lot, scans clean", async () => {
  const r = await scanStubs({ path: join(import.meta.dirname, "../../src") });
  assert.equal(r.ok, true, formatStubReport(r));
});

const none = "echo \"no checks reported on the 'x' branch\" >&2; exit 1";

test("verify_ci waits for pending checks, then reports the outcome", async () => {
  const gh = await fakeGh(
    "waits",
    `n=$(wc -l < '${join(work, "waits.calls")}')
[ "$n" -ge 3 ] && b=pass || b=pending
echo "[{\\"name\\":\\"ci\\",\\"state\\":\\"X\\",\\"bucket\\":\\"$b\\"},{\\"name\\":\\"docs\\",\\"state\\":\\"SKIPPED\\",\\"bucket\\":\\"skipping\\"}]"; exit 8`,
  );
  assert.equal((await verifyCi({ cwd: work, gh, pollMs: 10, graceMs: 0 })).status, "pass");
  assert.equal(await calls("waits"), 3);
  const failed = await fakeGh(
    "fails",
    `echo '[{"name":"ci","state":"FAILURE","bucket":"fail","link":"https://ci/1"}]'`,
  );
  const r = await verifyCi({ cwd: work, gh: failed, pollMs: 10 });
  assert.equal(r.status, "fail");
  assert.match(formatCiReport(r), /fail\s+ci {2}https:\/\/ci\/1/);
});

test("verify_ci: no pull request or no CI is not applicable; just after a push it waits for checks to register", async () => {
  const noPr = await fakeGh("nopr", 'echo "no pull requests found for branch \\"x\\"" >&2; exit 1');
  assert.equal((await verifyCi({ cwd: work, gh: noPr })).status, "not_applicable");
  const noCi = await fakeGh("noci", none);
  assert.equal((await verifyCi({ cwd: work, gh: noCi, pollMs: 10, graceMs: 50 })).status, "not_applicable");
  assert.ok((await calls("noci")) > 1);
  const late = await fakeGh(
    "late",
    `[ "$(wc -l < '${join(work, "late.calls")}')" -ge 3 ] || { ${none}; }
echo '[{"name":"ci","state":"SUCCESS","bucket":"pass"}]'`,
  );
  assert.equal((await verifyCi({ cwd: work, gh: late, pollMs: 10, graceMs: 200 })).status, "pass");
});

test("verify_ci: a timeout or an error is unknown, a network error is retried, and an option is not a PR", async () => {
  const pending = await fakeGh("pending", `echo '[{"name":"ci","state":"PENDING","bucket":"pending"}]'`);
  const timedOut = await verifyCi({ cwd: work, gh: pending, pollMs: 10, timeoutMs: 50 });
  assert.equal(timedOut.status, "unknown");
  assert.match(formatCiReport(timedOut), /UNKNOWN.*still pending/);
  assert.equal((await verifyCi({ cwd: work, gh: join(work, "no-gh") })).status, "unknown");
  const network = await fakeGh("network", 'echo "error connecting to api.github.com" >&2; exit 1');
  assert.equal((await verifyCi({ cwd: work, gh: network, pollMs: 10, timeoutMs: 100 })).status, "unknown");
  assert.ok((await calls("network")) > 1);
  for (const pr of ["-Rother/repo", "--web", "1; rm -rf x"])
    assert.match((await verifyCi({ cwd: work, gh: pending, pr })).reason ?? "", /invalid pr/, pr);
});

test("verify_ci: one early check is not the whole CI, and skipped checks alone are no pass", async () => {
  const early = await fakeGh(
    "early",
    `echo '[{"name":"dco","bucket":"pass"}'
[ "$(wc -l < '${join(work, "early.calls")}')" -lt 3 ] || echo ',{"name":"tests","bucket":"fail"}'
echo ']'`,
  );
  assert.equal((await verifyCi({ cwd: work, gh: early, pollMs: 10, graceMs: 2000 })).status, "fail");
  const skipped = await fakeGh("skipped", `echo '[{"name":"docs","bucket":"skipping"}]'`);
  assert.equal((await verifyCi({ cwd: work, gh: skipped, pollMs: 10, graceMs: 50 })).status, "not_applicable");
});

test("verify_stubs looks at every source extension and at links that lead out of the tree", async () => {
  const stub = "// Stub payment module\n";
  const root = await files("wide", { "App.jsx": stub, "a.mts": stub, "b.php": stub, "own/c.ts": "export {};\n" });
  const shared = await files("shared code", { "lib/pay.ts": stub });
  await symlink(shared, join(root, "link"));
  await symlink(join(root, "own"), join(root, "inner"));
  await symlink("/no/such/place", join(root, "dangling.ts"));
  const r = await scanStubs({ path: root });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.hits.map((h) => h.file).sort(), ["App.jsx", "a.mts", "b.php", "link/lib/pay.ts"]);
  const empty = await files("no-code", { "README.md": "x" });
  assert.match((await scanStubs({ path: empty })).error ?? "", /no source files/);
});

test("ordinary uses of the words are not stand-ins", () => {
  for (const text of [
    "// gRPC stub for the billing service",
    "import 'Mock Service Worker'",
    "// uses a fake timer function",
    "// a mock of the response",
  ])
    assert.equal(stubMarker(text), null, text);
  for (const text of ["# Stub denoise module", "# mock for now: response", "// fake billing service"])
    assert.ok(stubMarker(text), text);
});

test("verify_deploy: a huge body is not read whole, and naming a no-stub check is not being a stub", async () => {
  const url = await serve({
    "/": { body: "home" },
    "/healthz": { body: `{"checks":{"no-stub":"ok"}}${" ".repeat(5_000_000)}` },
  });
  const r = await verifyDeploy({ url, internal: true });
  assert.equal(r.ok, true, JSON.stringify(r.checks));
});

test("verify_deploy: cancelling also ends a TLS handshake that never answers", async () => {
  const mute = createServer(() => undefined);
  await new Promise<void>((done) => mute.listen(0, "127.0.0.1", done));
  const url = `https://127.0.0.1:${(mute.address() as AddressInfo).port}`;
  const started = Date.now();
  const r = await verifyDeploy({ url, signal: AbortSignal.timeout(200) });
  mute.close();
  assert.ok(Date.now() - started < 5_000);
  assert.equal(r.ok, false);
  assert.ok(!r.checks.some((c) => c.name === "http->https"), "a port of its own has no plain-http address");
});

test("the tools hand their verdict to hooks as details and resolve paths against the session's directory", async () => {
  await files("session/app", { "core.py": "# mock response for now\n" });
  const tools = buildVerifyTools(join(work, "out"));
  const run = async (name: string, params: object) => {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, name);
    const ctx = { cwd: join(work, "session") };
    return (await tool.execute("1", params as never, undefined, undefined, ctx as never)).details as VerifyDetails;
  };
  assert.deepEqual(await run("verify_stubs", { path: "app" }), {
    check: "stubs",
    status: "fail",
    target: join(work, "session/app"),
  });
  assert.equal((await run("verify_stubs", { path: "nowhere" })).status, "unknown");
});
