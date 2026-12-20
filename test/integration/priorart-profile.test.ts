import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensurePriorart } from "../../src/platform/priorartDependency.ts";
test("registration keeps a profile symlink and publishes complete settings without changing an open reader", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-profile-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "shared.json");
  const paths = {
    bin: process.execPath,
    config: join(root, "config.json"),
    source: root,
    remote: "",
    mcp: join(root, "mcp.json"),
  };
  writeFileSync(target, '{"mcpServers":{},"custom":true}', { mode: 0o600 });
  symlinkSync(target, paths.mcp);
  const before = statSync(target);
  assert.ok(ensurePriorart(paths, { rebuild: false }).mcpRegistered);
  assert.equal(realpathSync(paths.mcp), realpathSync(target));
  const after = statSync(target);
  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(target, "utf8")).custom, true);
  assert.ok(ensurePriorart(paths, { rebuild: false }).mcpRegistered);
  assert.equal(statSync(target).ino, after.ino);
});
