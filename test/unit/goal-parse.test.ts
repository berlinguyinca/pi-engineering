import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_CONDITION_CHARS, parseGoalCommand } from "../../src/goal/parse.ts";

const error = (args: string): string => {
  const parsed = parseGoalCommand(args);
  assert.equal(parsed.kind, "invalid", `${args} must be rejected`);
  return parsed.kind === "invalid" ? parsed.error : "";
};

describe("/goal arguments", () => {
  it("shows the status without arguments", () => {
    assert.deepEqual(parseGoalCommand("  "), { kind: "status" });
  });

  it("treats a subcommand word as one only when it is the whole argument", () => {
    for (const kind of ["pause", "resume", "clear"]) assert.deepEqual(parseGoalCommand(` ${kind} `), { kind });
    assert.deepEqual(parseGoalCommand("clear the build cache"), {
      kind: "set",
      condition: "clear the build cache",
      checks: [],
    });
    assert.deepEqual(parseGoalCommand("-- pause"), { kind: "set", condition: "pause", checks: [] });
  });

  it("reads checks in order together with the limits", () => {
    assert.deepEqual(
      parseGoalCommand(
        "--check \"npm run typecheck\" --max-turns 5 --check='npm test' --max-tokens=9000 -- it works -- well",
      ),
      {
        kind: "set",
        condition: "it works -- well",
        checks: ["npm run typecheck", "npm test"],
        maxTurns: 5,
        maxTokens: 9000,
      },
    );
  });

  it("passes a quoted check to the shell as typed", () => {
    const parsed = parseGoalCommand(String.raw`--check "grep '\d' \"a b\"" -- x`);
    assert.deepEqual(parsed.kind === "set" && parsed.checks, [String.raw`grep '\d' "a b"`]);
  });

  it("rejects invalid input with the reason", () => {
    assert.match(error('--check "npm test" it works'), /must separate/);
    assert.match(error('--check "npm test"'), /must separate/);
    assert.match(error('--check "npm test -- it works'), /unclosed quote/);
    assert.match(error("--check -- it works"), /needs a value/);
    assert.match(error("--turns 3 -- x"), /unknown option --turns/);
    for (const n of ["0", "-1", "1.5", "many", "1e3"]) assert.match(error(`--max-turns ${n} -- x`), /positive integer/);
    assert.match(error("--max-turns 3 --  "), /empty/);
    assert.match(error("x".repeat(MAX_CONDITION_CHARS + 1)), /longer than/);
    assert.equal(parseGoalCommand("x".repeat(MAX_CONDITION_CHARS)).kind, "set");
  });
});
