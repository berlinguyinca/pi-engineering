import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sandboxArgs } from "../../src/workers/headlessSandbox.ts";

test("sandbox refuses home as an output mount", () => {
  assert.throws(() => sandboxArgs(process.env.HOME ?? "/", ["/bin/true"]), /workspace/);
});
test(
  "worker confines writes or refuses a kernel without bind mounts",
  { skip: process.platform !== "linux" || !existsSync("/usr/bin/bwrap") },
  (t) => {
    const base = mkdtempSync(join(tmpdir(), "pi-test-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const work = join(base, "work");
    mkdirSync(work);
    const secret = join(base, "config");
    writeFileSync(secret, "private");
    const bridge = join(base, "bridge");
    mkdirSync(bridge);
    writeFileSync(join(bridge, "models.json"), "{}");
    // Independent capability check. The Hive Slurm namespace may reject even
    // the first system bind. Never infer host support from the worker result.
    const probe = spawnSync(
      "/usr/bin/bwrap",
      [
        "--unshare-all",
        "--unshare-user",
        "--disable-userns",
        "--ro-bind",
        "/usr/bin",
        "/usr/bin",
        "--ro-bind",
        "/usr/lib",
        "/usr/lib",
        "--ro-bind",
        "/usr/lib64",
        "/usr/lib64",
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib64",
        "/lib64",
        "/usr/bin/true",
      ],
      { encoding: "utf8", env: {} },
    );
    const args = sandboxArgs(
      work,
      [
        "/bin/sh",
        "-ec",
        `echo worker-started
test -z "$HOST_CREDENTIAL"
test ! -e /usr/local
test ! -r '${secret}'
test -r /opt/config/models.json
if echo changed > '${secret}'; then exit 2; fi
if echo changed > /opt/config/models.json; then exit 3; fi
if echo changed > /opt/input/bad; then exit 4; fi
echo scratch > "$HOME/output"
echo result > ./file; cat ./file`,
      ],
      bridge,
    );
    const result = spawnSync("/usr/bin/bwrap", args, { encoding: "utf8", env: { HOST_CREDENTIAL: "private" } });
    if (probe.status === 0) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "worker-started\nresult\n");
    } else {
      const denied =
        /bwrap: Can't bind mount \/usr\/bin on \/usr\/bin: Unable to mount source on destination: Invalid argument/;
      assert.equal(probe.status, 1, probe.stderr);
      assert.match(probe.stderr, denied);
      assert.equal(result.status, 1);
      assert.match(result.stderr, denied);
      assert.equal(result.stdout, "", "worker must not start when isolation is unavailable");
      t.diagnostic("Kernel refused system bind. Verified refusal before shell execution.");
    }
    assert.equal(readFileSync(secret, "utf8"), "private");

    assert.equal(existsSync(join(work, "file")), false);
    assert.equal(readFileSync(join(bridge, "models.json"), "utf8"), "{}");
  },
);
