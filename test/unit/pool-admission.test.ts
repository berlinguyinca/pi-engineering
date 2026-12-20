import assert from "node:assert/strict";
import test from "node:test";
import { poolFor } from "../../src/adapters/poolAdmission.ts";
test("implementation belongs to Pi and evaluation belongs to Claude", () => {
  assert.equal(poolFor("implement"), "pi");
  for (const role of ["plan", "spec", "judge", "review"] as const) assert.equal(poolFor(role), "claude");
  assert.throws(() => poolFor(JSON.parse('"other"')));
});
