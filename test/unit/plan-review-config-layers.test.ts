import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergePlanReviewLayers } from "../../src/plan/planReviewConfig.ts";

describe("plan review configuration", () => {
  it("layer merge: absent/disabled is off; malformed fails closed; repo can only raise", () => {
    const L = (raw?: unknown) => ({ raw });
    assert.equal(mergePlanReviewLayers({ global: L(), repo: L() }, "/tmp"), null);
    assert.equal(mergePlanReviewLayers({ global: L({ enabled: false }), repo: L() }, "/tmp"), null);
    const bad = mergePlanReviewLayers(
      { global: L({ enabled: true, modes: { high: "sometimes" } }), repo: L() },
      "/tmp",
    );
    assert.equal(bad?.adapter, null);
    assert.deepEqual(bad?.policy?.modes, { low: "require", medium: "require", high: "require", critical: "require" });
    assert.ok(bad?.configNotes.some((n) => /modes.high must be one of/.test(n)));
    const raised = mergePlanReviewLayers(
      {
        global: L({ enabled: true, modes: { low: "skip" }, max_revisions: 2 }),
        repo: L({ modes: { low: "offer", high: "skip" }, max_revisions: 1 }),
      },
      "/tmp/x",
    );
    assert.equal(raised?.policy?.modes?.low, "offer");
    assert.equal(raised?.policy?.modes?.high, "require");
    assert.equal(raised?.maxRevisions, 1);
    assert.ok(raised?.adapter);
    assert.equal(
      mergePlanReviewLayers({ global: L(), repo: L({ modes: { low: "offer" } }) }, "/tmp/x")?.policy?.modes?.low,
      "offer",
    );
  });
});
