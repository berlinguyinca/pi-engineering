import assert from "node:assert/strict";
import { test } from "node:test";

test("loop-recovery prompts keep a reviewer's context but still compact other roles", async () => {
  const { buildCompactedWorkerPrompt } = await import("../../src/workers/PiWorkerExecutor.ts");
  const context = `TEMPLATE-MARKER\n${"x".repeat(5_000)}\nTAIL-MARKER`;
  const base = { task: "t", tools: [], cwd: "/x", context } as never as Parameters<
    typeof buildCompactedWorkerPrompt
  >[0];
  const reviewer = buildCompactedWorkerPrompt({ ...base, role: "reviewer" } as never, null);
  const implementer = buildCompactedWorkerPrompt({ ...base, role: "implementer" } as never, null);
  assert.match(reviewer, /TAIL-MARKER/);
  assert.doesNotMatch(implementer, /TAIL-MARKER/);
});
