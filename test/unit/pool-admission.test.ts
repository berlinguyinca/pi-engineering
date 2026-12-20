import assert from "node:assert/strict";
import test from "node:test";
import { PoolAdmission, poolFor } from "../../src/adapters/poolAdmission.ts";
test("implementation belongs to Pi and evaluation belongs to Claude", () => {
  assert.equal(poolFor("implement"), "pi");
  for (const role of ["plan", "spec", "judge", "review"] as const) assert.equal(poolFor(role), "claude");
  assert.throws(() => poolFor(JSON.parse('"other"')));
});

test("invalid progress cannot update the pool", async () => {
  const pool = new PoolAdmission("unused");
  for (const n of [0, -1, Number.NaN, 0.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => pool.progress("job", "lease", n));
    await assert.rejects(pool.stalled(n));
  }
});
