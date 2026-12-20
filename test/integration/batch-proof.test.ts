import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyBatch } from "../../src/work/batchProof.ts";
import { dispatchBatch, observeBatch, processRunner } from "../../src/work/ledgerBatch.ts";
test("replay against pinned base counts mismatches and failed attempts survive reopen", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "proof-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", ...args]);
  git(repo, "init", "-q");
  writeFileSync(join(repo, "echo.cjs"), "process.stdin.pipe(process.stdout)");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "initial");
  const unusable = {
    checks: [{ id: "invalid", does: "read", done: "read", wrong: "unreadable", command: [join(repo, "absent")] }],
  };
  const policy = {
    retries: 1,
    checks: [
      {
        id: "echo",
        does: "echo input",
        done: "match bytes",
        wrong: "output differs",
        command: [process.execPath, "echo.cjs"],
        inputs: ["one", "two"],
      },
    ],
  };
  const [handle] = await dispatchBatch({
    batch: "proof",
    repo,
    backend: processRunner(process.execPath, ["-e", "process.exit(0)"]),
    tasks: [{ id: "test", owner: "builder", task: "Preserve echo output" }],
    proof: policy,
  });
  await handle!.done;
  const tree = handle!.worktree!;
  writeFileSync(join(tree, "echo.cjs"), 'console.log("changed")');
  await assert.rejects(verifyBatch(repo, "proof", "test", policy), /clean/);
  git(tree, "commit", "-qam", "change");
  const first = await verifyBatch(repo, "proof", "test", policy);
  assert.equal(first.status, "failed");
  assert.equal(first.checks[0]?.mismatches, 2);
  assert.equal(first.checks[0]?.recorded, 2);
  assert.equal(first.checks[0]?.replayed, 2);
  assert.equal((await verifyBatch(repo, "proof", "test", policy)).status, "escalated");
  await assert.rejects(verifyBatch(repo, "proof", "test", policy), /escalated/);
  const row = (await observeBatch(repo, "proof"))[0]!;
  assert.equal(row.proofs.length, 2);
  assert.equal(row.status, "escalated");
  const [missing] = await dispatchBatch({
    batch: "missing",
    repo,
    backend: processRunner(process.execPath, ["-e", "process.exit(0)"]),
    tasks: [{ id: "test", owner: "builder", task: "test command" }],
    proof: unusable,
  });
  await missing!.done;
  const result = await verifyBatch(repo, "missing", "test", unusable);
  assert.equal(result.status, "inconclusive");
  assert.deepEqual(result.failed, []);
});
