import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCompactedWorkerPrompt } from "../../src/workers/PiWorkerExecutor.ts";
import type { WorkerRequest } from "../../src/workers/WorkerExecutor.ts";
import { buildSystemPrompt } from "../../src/workers/prompts.ts";

// Only a worker's own commits are recovered after a wall-clock timeout, so the
// roles that edit the repository must be told to commit as they go — but ONLY
// inside a worktree the broker isolated for them. A fallback run in the user's
// own checkout must never be told to commit there.
const MUTATING = ["implementer", "debugger", "test-generator", "clean-room-challenger"] as const;
const ISOLATED = { isolatedWorktree: true };

describe("commit discipline in the system prompt", () => {
  it("mutating roles in an isolated worktree are told to commit when a coherent step is done", () => {
    for (const role of MUTATING) {
      const prompt = buildSystemPrompt(role, "change the widget", undefined, ISOLATED);
      assert.match(prompt, /Commit discipline/, role);
      assert.match(prompt, /Commit when a coherent step is done; uncommitted work is harvested automatically\./, role);
      for (const forbidden of [/never switch branches/i, /rebase/i, /amend/i, /push/i]) {
        assert.match(prompt, forbidden, `${role}: ${forbidden}`);
      }
    }
  });

  it("without the isolated-worktree flag no role is told to commit", () => {
    for (const role of MUTATING) {
      assert.doesNotMatch(buildSystemPrompt(role, "change the widget"), /Commit discipline/, role);
      assert.doesNotMatch(
        buildSystemPrompt(role, "change the widget", undefined, { isolatedWorktree: false }),
        /Commit discipline/,
        role,
      );
    }
  });

  it("read-only roles get no commit instruction, even in a worktree", () => {
    assert.doesNotMatch(buildSystemPrompt("reviewer", "review the widget", undefined, ISOLATED), /Commit discipline/);
  });
});

describe("commit discipline in the compacted (recovery) prompt", () => {
  const req = (role: WorkerRequest["role"], isolatedWorktree?: boolean): WorkerRequest => ({
    role,
    task: "t",
    tools: [],
    cwd: "/repo",
    ...(isolatedWorktree === undefined ? {} : { isolatedWorktree }),
  });

  it("carries the rule for a mutating role in an isolated worktree", () => {
    assert.match(buildCompactedWorkerPrompt(req("implementer", true), null), /[Cc]ommit when a coherent step is done/);
  });

  it("omits it for a reviewer, and for a mutating role outside an isolated worktree", () => {
    assert.doesNotMatch(
      buildCompactedWorkerPrompt(req("reviewer", true), null),
      /[Cc]ommit when a coherent step is done/,
    );
    assert.doesNotMatch(buildCompactedWorkerPrompt(req("implementer"), null), /[Cc]ommit when a coherent step is done/);
  });
});
