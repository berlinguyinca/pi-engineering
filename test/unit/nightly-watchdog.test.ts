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
