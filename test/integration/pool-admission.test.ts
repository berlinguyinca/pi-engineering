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

test("repeated heartbeats and stale progress cannot conceal a stuck worker", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "progress-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "pool.jsonl");
  const pool = new PoolAdmission(file);
  await pool.configure({ pi: 1, claude: 0 });
  await pool.register({ taskId: "one", worktree: dir, role: "implement" });
  const { entry } = await pool.claim("one", "pi", "a");
  const lease = entry!.lease!;
  const at = entry!.heartbeat!;
  await pool.heartbeat("one", lease);
  const overdue = await pool.stalled(1, at + 1);
  assert.equal(overdue.length, 1);
  assert.equal(overdue[0]?.taskId, "one");
  assert.equal((await pool.progress("one", lease, 2)).accepted, true);
  assert.equal((await pool.progress("one", lease, 1)).reason, "old-progress");
  const current = (await new PoolAdmission(file).list())[0]!;
  assert.deepEqual(await pool.stalled(100, current.progressAt! + 99), []);
  assert.equal((await pool.stalled(100, current.progressAt! + 100)).length, 1);
  await pool.finish("one", lease, "lost");
  const replacement = await pool.claim("one", "pi", "b");
  assert.equal((await pool.progress("one", lease, 3)).reason, "stale");
  assert.equal((await pool.progress("one", replacement.entry!.lease!, 1)).accepted, true);
});

test("legacy heartbeats retain the first observation within each lease", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "legacy-pool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "events.jsonl");
  const store = await Ledger.create(file);
  const pool = new PoolAdmission(file);
  for (const heartbeat of [100, 200]) {
    await store.emitEvent(
      "pool.admission",
      null,
      { type: "system" },
      {
        entry: {
          taskId: "legacy",
          worktree: dir,
          role: "review",
          status: "running",
          lease: "legacy-lease",
          jobId: "old",
          losses: 0,
          heartbeat,
        },
      },
    );
  }
  assert.equal((await pool.stalled(90, 210)).length, 1);
  assert.equal((await pool.list())[0]?.progressAt, 100);
});
