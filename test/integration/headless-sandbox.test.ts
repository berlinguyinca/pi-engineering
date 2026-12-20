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
  "real isolated worker writes scratch and work only",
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
    const args = sandboxArgs(
      work,
      [
        "/bin/sh",
        "-ec",
        `test -z "$HOST_CREDENTIAL"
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
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(secret, "utf8"), "private");
    assert.equal(result.stdout, "result\n");
    assert.equal(existsSync(join(work, "file")), false);
    assert.equal(readFileSync(join(bridge, "models.json"), "utf8"), "{}");
  },
);
