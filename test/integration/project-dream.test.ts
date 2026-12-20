import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { guardDream, runDream } from "../../src/blackhole/projectDream.ts";

test("hourly isolated proposal survives restart and rejects unrelated files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dream-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" });
  git("init", "-q");
  mkdirSync(join(root, ".pi"));
  writeFileSync(join(root, ".pi/dream.json"), JSON.stringify({ files: ["MEMORY.md"], intervalMinutes: 60 }));
  git("add", ".pi");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "initial");
  const logs = join(root, "logs");
  mkdirSync(logs);
  writeFileSync(
    join(logs, "a.jsonl"),
    [
      JSON.stringify({ type: "session", cwd: root }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", timestamp: 123, content: [{ type: "text", text: "Decision[ci]: Woodpecker" }] },
      }),
    ].join("\n"),
  );
  const result = await runDream(root, logs);
  assert.equal(result.status, "proposed");
  const tree = result.worktree!;
  assert.match(readFileSync(join(tree, "MEMORY.md"), "utf8"), /Woodpecker/);
  assert.ok(!existsSync(join(root, "MEMORY.md")));
  assert.equal((await runDream(root, logs)).status, "scheduled");
  assert.equal((await runDream(root, logs, true)).status, "unchanged");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "next");
  assert.equal((await runDream(root, logs, true)).status, "pending");
  writeFileSync(join(tree, ".pi/dream.json"), "changed");
  git("-C", tree, "add", ".pi/dream.json");
  writeFileSync(join(tree, "unexpected"), "unsafe");
  assert.throws(() => guardDream(tree, ["MEMORY.md"]), /outside/);
  assert.ok(!existsSync(join(tree, "unexpected")));
  assert.equal(git("-C", tree, "diff", "--cached", "--name-only"), "MEMORY.md\n");
  assert.ok(existsSync(join(tree, "MEMORY.md")));
});
