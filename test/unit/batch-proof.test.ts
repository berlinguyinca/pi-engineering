import assert from "node:assert/strict";
import test from "node:test";
import { proofPolicy, verdict } from "../../src/work/batchProof.ts";
test("proof requires acceptance checks, executable arguments and a constrained judge", () => {
  const check = {
    id: "build",
    does: "compile",
    done: "exit 0",
    wrong: "diagnostic",
    command: [process.execPath, "-v"],
  };
  assert.equal(proofPolicy({ checks: [check] }).retries, 3);
  for (const data of [
    { checks: [] },
    { checks: [check, check] },
    { checks: [{ ...check, command: ["node"] }] },
    { checks: [check], model: "--help" },
    { checks: [check], retries: 0 },
    { checks: [{ ...check, id: "@judge" }] },
  ])
    assert.throws(() => proofPolicy(data));
  for (const text of ["PASS", "FAIL\nPASS", "PASS despite failure", "FAIL\nwrong"]) assert.equal(verdict(text), false);
  assert.equal(verdict("PASS\n\nFindings: matched"), true);
  assert.equal(verdict("PASS\nMatched the fixture."), true);
});
