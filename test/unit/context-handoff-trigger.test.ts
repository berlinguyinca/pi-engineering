import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONTEXT_USAGE_SUMMARY, QUOTA_EXHAUSTED_SUMMARY, sanitizeWorkerActivity } from "../../src/workers/activity.ts";

describe("worker activity carries the signals as numbers only", () => {
  it("context usage passes the sanitizer; garbage does not", () => {
    const ok = sanitizeWorkerActivity({
      kind: "state",
      summary: CONTEXT_USAGE_SUMMARY,
      meaningfulProgress: false,
      context: { tokens: 800, window: 1000, model: "gw/test" },
    });
    assert.deepEqual(ok?.context, { tokens: 800, window: 1000, model: "gw/test" });
    for (const context of [
      { tokens: -1, window: 1000, model: "m" },
      { tokens: 5, window: 0, model: "m" },
      { tokens: 5, window: 10, model: "bad model\nwith newline" },
      undefined,
    ]) {
      assert.equal(
        sanitizeWorkerActivity({
          kind: "state",
          summary: CONTEXT_USAGE_SUMMARY,
          meaningfulProgress: false,
          context,
        } as never),
        null,
      );
    }
  });

  it("quota failure passes the sanitizer only as 'quota'", () => {
    assert.equal(
      sanitizeWorkerActivity({
        kind: "state",
        summary: QUOTA_EXHAUSTED_SUMMARY,
        meaningfulProgress: false,
        inferenceFailure: "quota",
      })?.inferenceFailure,
      "quota",
    );
    assert.equal(
      sanitizeWorkerActivity({ kind: "state", summary: QUOTA_EXHAUSTED_SUMMARY, meaningfulProgress: false } as never),
      null,
    );
  });
});
