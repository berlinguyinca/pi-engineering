import assert from "node:assert/strict";
import test from "node:test";
import { condense, dreamConfig, sessionNotes } from "../../src/blackhole/projectDream.ts";

test("memory supersedes by topic, redacts and replays deterministically", () => {
  const first = { key: "decision/build", value: "npm", at: 1 };
  const next = { ...first, value: "pnpm password=secretValue", at: 2 };
  const old = condense("Human notes\n", [first]);
  const result = condense(old, [next, first]);
  assert.match(result, /^Human notes/);
  assert.match(result, /pnpm/);
  assert.match(result, /superseded/);
  assert.doesNotMatch(result, /npm\b(?! )|secretValue/);
  assert.equal(condense(result, [first, next]), result);
  assert.equal(condense(result, [first]), result);
});
test("only labelled assistant text in this project's Pi sessions is eligible", () => {
  const line = JSON.stringify({
    type: "message",
    message: {
      role: "assistant",
      timestamp: 17,
      content: [
        { type: "text", text: "- State[ci]: green\ntranscript" },
        { type: "thinking", thinking: "hidden" },
      ],
    },
  });
  const log = [JSON.stringify({ type: "session", cwd: "/project" }), line, line.replace("assistant", "user")].join(
    "\n",
  );
  assert.deepEqual(sessionNotes(log, "/project"), [{ key: "state/ci", value: "green", at: 17 }]);
  assert.deepEqual(sessionNotes(log, "/other"), []);
});
test("memory targets exclude policies and traversal", () => {
  for (const file of ["../MEMORY.md", "AGENTS.md", ".pi/MEMORY.md", "src/index.ts", "CLAUDE.md"])
    assert.throws(() => dreamConfig({ files: [file] }));
  assert.throws(() => dreamConfig({ intervalMinutes: 0 }));
});
test("partial writes and invalid entries do not leak session payloads", () => {
  const header = JSON.stringify({ type: "session", cwd: "/project" });
  assert.deepEqual(sessionNotes(`${header}\n{"text":"sensitive`, "/project"), []);
  assert.throws(() => sessionNotes(`${header}\n{"text":"sensitive\n`, "/project"), /^Error: Invalid session record 2$/);
  assert.equal(
    condense("", [
      { key: "fact/x", value: "<>", at: 0 },
      { key: "fact/y", value: "hi", at: -1 },
    ]),
    "",
  );
});
