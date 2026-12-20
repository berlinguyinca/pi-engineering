import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PoolAdmission } from "../../src/adapters/poolAdmission.ts";
import { Ledger } from "../../src/ledger/Ledger.ts";
test("20 simultaneous controllers share a hard cap and fence stale exits", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "ledger.jsonl");
  const open = () => new PoolAdmission(file);
  const limits = { pi: 2, claude: 1 };
  await open().configure(limits);
  const jobs = Array.from({ length: 20 }, (_, i) => ({
    taskId: `task-${i}`,
    role: "implement" as const,
    worktree: join(dir, `tree-${i}`),
  }));
  for (const job of jobs) await open().register(job);
  const result = await Promise.all(jobs.map((j, i) => open().claim(j.taskId, "pi", `job-${i}`)));
  assert.equal(result.filter((r) => r.accepted).length, 2);
  const running = await open().list();
  assert.equal(running.filter((r) => r.status === "running").length, 2);
  assert.equal((await open().claim("task-10", "claude", "review")).reason, "cross-role");
  const first = running.find((r) => r.status === "running")!;
  assert.equal((await open().claim(first.taskId, "pi", first.jobId!)).entry?.lease, first.lease);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await open().overdue(1)).length, 2);
  assert.equal((await open().finish(first.taskId, first.lease!, "lost")).accepted, true);
  const next = await open().claim(first.taskId, "pi", "replacement");
  assert.ok(next.accepted);
  assert.equal((await open().finish(first.taskId, first.lease!, "success")).accepted, false);
  assert.equal((await open().list()).find((r) => r.taskId === first.taskId)?.worktree, first.worktree);
  assert.ok((await Ledger.create(file)).events().some((r) => r.payload.reason === "cross-role"));
});
