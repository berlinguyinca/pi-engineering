import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { report } from "../../scripts/token-economy.ts";
test("missing or duplicated jobs invalidate the comparison", () => {
  const corpus = JSON.parse(readFileSync("docs/evidence/token-economy.json", "utf8"));
  assert.equal(report(corpus).length, 6);
  assert.throws(() => report(corpus.slice(1)));
  assert.throws(() => report([...corpus.slice(1), corpus[1]]));
});
