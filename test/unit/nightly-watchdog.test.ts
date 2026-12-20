import assert from "node:assert/strict";
import test from "node:test";
import { assessNight, nightWindow } from "../../src/work/nightlyWatchdog.ts";
test("watchdog uses first 01:15 Pacific including the fall clock repeat", () => {
  for (const [day, iso] of [
    ["2026-01-20", "2026-01-20T09:00Z"],
    ["2026-07-20", "2026-07-20T08:00Z"],
    ["2026-11-01", "2026-11-01T08:00Z"],
  ] as const) {
    const start = Date.parse(iso);
    assert.equal(nightWindow(day).start, start);
    assert.equal(assessNight(day, [], start + 899999).status, "waiting");
    assert.equal(assessNight(day, [], start + 900000).status, "missing");
    assert.equal(assessNight(day, [start + 900001], start + 3600000).status, "late");
    assert.equal(assessNight(day, [start, start + 1], start + 20).status, "duplicate");
    assert.equal(assessNight(day, [start - 100], start + 900000).status, "missing");
  }
  assert.throws(() => nightWindow("2026-02-30"));
});

import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectNight, pacificDay, recordNight } from "../../src/work/nightlyWatchdog.ts";
test("a missed previous night cannot be backfilled or hidden by redelivery", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "observations");
  const previous = pacificDay(Date.now() - 48 * 60 * 60 * 1000);
  assert.equal((await inspectNight(path, previous)).status, "missing");
  const id = await recordNight(path, "r1", "room1");
  assert.equal(await recordNight(path, "r1", "room1"), id);
  assert.equal((await inspectNight(path, previous)).status, "missing");
  await assert.rejects(recordNight(path, "r1", "room2"));
  await assert.rejects(recordNight(path, "r2", "invalid room"));
  const alias = join(dir, "alias");
  symlinkSync(path, alias);
  await assert.rejects(inspectNight(alias, previous));
  await assert.rejects(recordNight(alias, "r2", "room2"));
});
