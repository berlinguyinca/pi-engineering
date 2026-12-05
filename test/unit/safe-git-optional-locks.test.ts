import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { noOptionalLocks, safeGit, subcommandIndex } from "../../src/git/safeGit.ts";

const sh = promisify(execFile);

describe("noOptionalLocks keeps a read-only probe a reader", () => {
  it("inserts git's global option before the subcommand", () => {
    assert.deepEqual(noOptionalLocks(["status", "--porcelain"]), ["--no-optional-locks", "status", "--porcelain"]);
    assert.deepEqual(noOptionalLocks(["-C", "/repos/candidate", "diff", "--name-only"]), [
      "-C",
      "/repos/candidate",
      "--no-optional-locks",
      "diff",
      "--name-only",
    ]);
  });

  it("is idempotent, and the subcommand is still where safeGit looks for it", () => {
    const once = noOptionalLocks(["-C", "/repos/candidate", "status", "--short"]);
    assert.deepEqual(noOptionalLocks(once), once);
    assert.equal(subcommandIndex(once), 3, "safeGit must still resolve the subcommand to validate it");
    assert.equal(subcommandIndex(["--no-optional-locks", "status"]), 1);
  });

  it("leaves a command that already carries it alone, whatever the position", () => {
    const already = ["-C", "/repos/candidate", "--no-optional-locks", "status", "--porcelain", "-z"];
    assert.deepEqual(noOptionalLocks(already), already);
  });

  it("safeGit accepts the option, and it is what lets a reader read while the lock is held", async () => {
    const root = await mkdtemp(join(tmpdir(), "optional-locks-"));
    try {
      await sh("git", ["-C", root, "init", "-q"]);
      await sh("git", ["-C", root, "config", "user.email", "probe@example.invalid"]);
      await sh("git", ["-C", root, "config", "user.name", "Probe"]);
      await mkdir(join(root, "src"), { recursive: true });
      await writeFile(join(root, "src", "add.js"), "export function add(a, b) { return a + b;\n}\n");
      await sh("git", ["-C", root, "add", "-A"]);
      await sh("git", ["-C", root, "commit", "-q", "-m", "base"]);
      await writeFile(join(root, "src", "add.js"), "export function add(a, b) { return a + b + 1;\n}\n");
      // somebody else is mid-write on the index for the duration of this block
      await writeFile(join(root, ".git", "index.lock"), "");

      const reading = await safeGit(noOptionalLocks(["status", "--porcelain"]), {
        cwd: root,
        trust: "operator",
        timeoutMs: 20_000,
      });
      assert.equal(reading.code, 0, `a reader must not need the lock: ${reading.stderr}`);
      assert.deepEqual(reading.stdout.split("\n").filter(Boolean), [" M src/add.js"]);

      // ...while a command that must own the index does fail, which is why the fingerprint serialises.
      const needsIndex = await safeGit(["write-tree"], { cwd: root, trust: "operator", timeoutMs: 20_000 });
      assert.notEqual(needsIndex.code, 0);
      assert.match(needsIndex.stderr, /index\.lock/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
