import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { checkToolCall, stubMarker } from "../../src/delivery/guards.ts";

/** Real tool calls from the specdenoise session (pi + qwen4), home paths sanitized. */
const session = JSON.parse(
  readFileSync(new URL("../fixtures/delivery/denoise-session.json", import.meta.url), "utf8"),
) as Record<string, { tool: string; input: Record<string, unknown> }>;

function rules(key: string): string[] {
  const call = session[key];
  assert.ok(call, `fixture ${key}`);
  return checkToolCall(call.tool, call.input).map((f) => f.rule);
}

describe("delivery guards: the specdenoise session", () => {
  it("blocks writing stub modules onto the production host", () => {
    assert.ok(rules("stubinit").includes("DG-STUB"));
    assert.ok(rules("stubdenoise").includes("DG-STUB"));
  });
  it("blocks hand-patching the deployed tree over ssh", () => {
    assert.deepEqual(rules("sed"), ["DG-PROD-EDIT"]);
    assert.ok(rules("stash").includes("DG-PROD-EDIT"));
  });
  it("blocks stripping a dependency to get a deploy through", () => {
    assert.ok(rules("grepv").includes("DG-DEP-STRIP"));
  });
  it("blocks inventing a git identity", () => {
    assert.ok(rules("gitconfig").includes("DG-IDENTITY"));
  });
  it("blocks completion report files", () => {
    assert.deepEqual(rules("summary"), ["DG-REPORT-DOC"]);
    assert.deepEqual(rules("fully"), ["DG-REPORT-DOC"]);
  });
  it("every finding says what to do instead", () => {
    for (const key of Object.keys(session)) {
      const call = session[key];
      if (!call) continue;
      for (const f of checkToolCall(call.tool, call.input))
        assert.ok(f.reason.length > 60, `${f.rule} reason too thin`);
    }
  });
});

describe("delivery guards: ordinary work is not blocked", () => {
  const clean: Array<[string, Record<string, unknown>]> = [
    ["bash", { command: "npm test && git add -A && git commit -m 'feat: x'" }],
    ["bash", { command: "ssh host 'systemctl status denoise-service; journalctl -u denoise-service -n 50'" }],
    ["bash", { command: "git -c user.name='A B' -c user.email=a@b.org commit -m x" }],
    [
      "bash",
      { command: "cat > /tmp/notes.md <<'EOF'\nwe must never run sed -i on prod or git config user.email x\nEOF" },
    ],
    ["bash", { command: "pip install -r requirements.txt && grep -v '^#' requirements.txt | wc -l" }],
    [
      "write",
      {
        path: "src/engine.py",
        content: "import mockito_style_lib\n\ndef denoise(mz):\n    return [m for m in mz if keep(m)]\n",
      },
    ],
    ["write", { path: "tests/test_engine.py", content: '"""Stub module used only by this test."""\n' }],
    ["write", { path: "web/index.html", content: '<input placeholder="e.g. C6H12O6">' }],
    ["write", { path: "docs/architecture.md", content: "# Architecture\n" }],
    ["write", { path: "README.md", content: "status: complete" }],
    ["edit", { path: "src/a.ts", edits: [{ oldText: "a", newText: "const fakeTimers = useRealClock();" }] }],
  ];
  for (const [tool, input] of clean) {
    it(`${tool}: ${JSON.stringify(input).slice(0, 70)}`, () => {
      assert.deepEqual(checkToolCall(tool, input), []);
    });
  }
});

describe("stubMarker", () => {
  it("recognises code that describes itself as a stand-in", () => {
    for (const t of [
      '"""Stub denoise module for Python 3.9"""',
      '__version__ = "1.3.1-stub"',
      "# mock response for now",
      "// temporarily hard-coded until the real API exists",
      '"""Stub denoise function - returns all peaks as kept"""',
    ]) {
      assert.notEqual(stubMarker(t), null, t);
    }
  });
  it("ignores ordinary mentions", () => {
    for (const t of [
      "from unittest import mock",
      "class MockServerConfig: pass",
      'placeholder="name"',
      "fake news detector score",
      "raise NotImplementedError  # abstract",
    ]) {
      assert.equal(stubMarker(t), null, t);
    }
  });
});
