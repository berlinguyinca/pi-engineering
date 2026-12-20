import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectNight, pacificDay, recordNight } from "../../src/work/nightlyWatchdog.ts";
test("one durable observation per run survives concurrent redelivery", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "watchdog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "night.jsonl");
  await Promise.all(Array.from({ length: 6 }, () => recordNight(file, "run-1", "room-1")));
  const report = await inspectNight(file, pacificDay(Date.now()));
  assert.equal(report.observed, 1);
  await assert.rejects(recordNight(file, "run-1", "other"));
  await assert.rejects(recordNight(file, "run-2", "room-1"));
});
