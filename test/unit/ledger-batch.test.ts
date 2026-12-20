import assert from "node:assert/strict";
import test from "node:test";
import { validateBatch } from "../../src/work/ledgerBatch.ts";
test("preflight rejects ambiguous batches before side effects", () => {
  const task = { id: "a", owner: "agent", task: "build" };
  for (const tasks of [
    [],
    [task, task],
    [{ ...task, id: "../evil" }],
    [{ ...task, task: "--help" }],
    [{ ...task, task: "password=never-store-this" }],
    [{ ...task, role: "reviewer" }],
    [{ ...task, owner: " " }],
    [{ ...task, task: "" }],
  ])
    assert.throws(() => validateBatch(tasks));
  assert.doesNotThrow(() => validateBatch([task]));
});
