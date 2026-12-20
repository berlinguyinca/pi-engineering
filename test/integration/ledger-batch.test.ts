import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { dispatchBatch, observeBatch, processRunner } from "../../src/work/ledgerBatch.ts";
test("one dispatch fans out to three private worktrees and ledger recovers status", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "batch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=agent@example.org", "commit", "--allow-empty", "-qm", "base");
  const tasks = ["a", "b", "c"].map((id) => ({ id, owner: id, task: id }));
  const input = {
    repo: root,
    batch: "one",
    tasks,
    backend: processRunner(process.execPath, [
      "-e",
      'require("node:fs").writeFileSync("result",process.argv[1]);if(process.argv[1]==="b")process.exit(2)',
    ]),
  };
  const handles = await dispatchBatch(input);
  await Promise.all(handles.map((h) => h.done));
  const rows = await observeBatch(root, "one");
  assert.deepEqual(
    rows.map((r) => r.status),
    ["awaiting-proof", "blocked", "awaiting-proof"],
  );
  assert.equal(new Set(rows.map((r) => r.dispatchedAt)).size, 1);
  assert.equal(new Set(rows.map((r) => r.worktree)).size, 3);
  for (const row of rows) assert.equal(readFileSync(join(row.worktree, "result"), "utf8"), row.id);
  assert.ok(!existsSync(join(root, "result")));
  assert.deepEqual(await observeBatch(root, "one"), rows);
  await assert.rejects(dispatchBatch(input), /exists/);
});
