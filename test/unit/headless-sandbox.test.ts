import assert from "node:assert/strict";
import test from "node:test";
import { allowedRequest } from "../../src/workers/headlessSandbox.ts";
test("worker broker pins model, strips overrides and refuses media", () => {
  const request = { model: "qwen4", messages: [{ role: "user", content: "review" }], max_tokens: 99999 };
  assert.equal(allowedRequest(request, "qwen4").max_tokens, 4096);
  assert.throws(() => allowedRequest(request, "other"));
  assert.throws(() =>
    allowedRequest({ ...request, messages: [{ role: "user", content: [{ type: "image_url" }] }] }, "qwen4"),
  );
});

test("a terminal SSE choice proves completion even when Pi closes before HTTP EOF", async () => {
  const { completionTracker } = await import("../../src/workers/headlessSandbox.ts");
  const tracker = completionTracker();
  assert.equal(tracker('data: {"choices":[{"finish_reason":null}]}\n\ndata: {"choices":[{"finish_rea'), false);
  assert.equal(tracker('son":"stop"}]}\r\n'), true);
  assert.equal(completionTracker()("data: [DONE]\n"), false);
  assert.equal(completionTracker()('data: {"error":"failed"}\n'), false);
  assert.equal(completionTracker()('data: {"choices":[{"finish_reason":"length"}]}\n'), false);
});
