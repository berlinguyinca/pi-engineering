import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "../../src/ledger/Ledger.ts";
import { parseIdle } from "../../src/work/idleProposal.ts";
import { LedgerRunQueue } from "../../src/work/ledgerRunExecutor.ts";
test("real queued work wins, aborts idle jobs and durable reservations cap restarts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "idle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);
  const queue = new LedgerRunQueue({ ledger: await Ledger.create(join(dir, "ledger.jsonl")) });
  const config = parseIdle({
    enabled: ["docs"],
    secondsPerDay: 1,
    items: [{ category: "docs", id: "guide", prompt: "Review", files: ["missing.md"] }],
  });
  const run = () => queue.idleCycle(dir, config);
  const first = run();
  await new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (existsSync(join(dir, ".git/pi-idle/budget.json"))) {
        clearInterval(timer);
        clearTimeout(deadline);
        resolve();
      }
    }, 5);
    const deadline = setTimeout(() => {
      clearInterval(timer);
      reject(Error("No reservation"));
    }, 5000);
  });
  queue.enqueue(
    {
      taskId: "primary",
      runId: "r",
      payload: "task",
      backend: "agent",
      risk: "low",
      isolation: "none",
      authority: { generation: 1, actor: { kind: "human", id: "operator" } },
    },
    [],
  );
  assert.equal((await first).status, "preempted");
  assert.equal((await run()).status, "busy");
  assert.equal(queue.dequeue()?.taskId, "primary");
  assert.equal((await run()).status, "busy");
  queue.markCompleted("r");
  assert.equal((await run()).status, "budget");
});
test("failed input refunds unused seconds and is parked for the day", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "idle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);
  const config = parseIdle({
    enabled: ["docs"],
    secondsPerDay: 60,
    items: ["first", "second"].map((id) => ({ category: "docs", id, prompt: "Review", files: ["missing.md"] })),
  });
  const queue = new LedgerRunQueue({ ledger: await Ledger.create(join(dir, "ledger.jsonl")) });
  for (const status of ["failed", "failed", "empty"]) assert.equal((await queue.idleCycle(dir, config)).status, status);
});
