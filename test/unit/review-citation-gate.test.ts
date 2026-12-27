import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CLAIM_DISCIPLINE, buildSystemPrompt, wantsClaimDiscipline } from "../../src/workers/prompts.ts";

describe("claim discipline in the reviewer prompt", () => {
  it("goes to the roles whose findings carry a verdict", () => {
    for (const role of ["reviewer", "security-review", "architecture-reviewer", "performance-review"] as const) {
      assert.equal(wantsClaimDiscipline(role), true, role);
      assert.match(buildSystemPrompt(role, "review the candidate"), /Claim discipline:/);
    }
    for (const role of ["implementer", "scout", "planner", "clean-room-challenger"] as const) {
      assert.equal(wantsClaimDiscipline(role), false, role);
      assert.ok(!buildSystemPrompt(role, "do the work").includes("Claim discipline:"));
    }
  });

  it("says plainly that prose about behaviour is not evidence of it", () => {
    assert.match(CLAIM_DISCIPLINE, /CLAIM about behaviour, never evidence of it/);
    assert.match(CLAIM_DISCIPLINE, /claimed by <file>:<line> \(comment\), not probed/);
    assert.match(CLAIM_DISCIPLINE, /search the whole tree, read every hit/);
    assert.match(CLAIM_DISCIPLINE, /text the tool shows the user, removing that name is a defect/);
  });
});
