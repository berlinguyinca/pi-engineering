import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { launchOptions, webRevision } from "../../scripts/supervised-web.ts";

test("supervised web only loads the pinned extension in an isolated session", () => {
  assert.match(webRevision, /^[0-9a-f]{40}$/);
  const { args, env } = launchOptions("/isolated", "/project", "medium");
  assert.equal(env.HOME, "/isolated");
  assert.equal(env.PI_WEB_LENGTH, "medium");
  assert.equal(env.PI_WEB_SUPERVISED, "1");
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "LANG", "PATH", "PI_WEB_LENGTH", "PI_WEB_SUPERVISED", "TERM"]);
  assert.ok(args.includes("--no-extensions") && args.includes("--no-builtin-tools"));
  assert.ok(args.includes("--no-mcp") && args.includes("--no-context-files"));
  assert.equal(args[args.indexOf("-e") + 1], "/project/dist/supervised.js");
  assert.equal(args[args.indexOf("--model") + 1], "qwen4");
});

test("a noninteractive worker cannot prepare or launch research", () => {
  const run = spawnSync(process.execPath, ["scripts/supervised-web.ts"], { encoding: "utf8" });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /interactive terminal/);
});

import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installProvider } from "../../scripts/supervised-web.ts";

test("refuses an existing Pi directory before writing provider credentials", () => {
  const home = mkdtempSync(join(tmpdir(), "provider-test-"));
  try {
    mkdirSync(join(home, "existing"));
    symlinkSync(join(home, "existing"), join(home, ".pi"));
    assert.throws(() => installProvider(home, "local"), /EEXIST/);
    rmSync(join(home, ".pi"));
    installProvider(home, "local");
    assert.equal(statSync(join(home, ".pi/agent/models.json")).mode & 0o777, 0o600);
    assert.throws(() => installProvider(home, "local"), /EEXIST/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
