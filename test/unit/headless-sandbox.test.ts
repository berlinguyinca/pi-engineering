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
