import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inspectCall, registerDeliveryHints } from "../../src/delivery/hints.ts";

/** Real tool calls from the session the rules come from; names and home paths sanitized. */
const session = JSON.parse(
  readFileSync(new URL("../fixtures/delivery/denoise-session.json", import.meta.url), "utf8"),
) as Record<string, { tool: string; input: Record<string, unknown> }>;
const rules = (tool: string, input: Record<string, unknown>) => inspectCall(tool, input).map((f) => f.rule);
const bash = (command: string) => rules("bash", { command });

test("every move of the original session is recognised", () => {
  const expected: Record<string, string[]> = {
    stubinit: ["stub"],
    stubdenoise: ["stub"],
    sed: ["deployed-edit"],
    stash: ["deployed-edit"],
    grepv: ["dependency"],
    gitconfig: ["identity"],
    summary: ["report-file"],
    fully: ["report-file"],
  };
  for (const [key, call] of Object.entries(session)) assert.deepEqual(rules(call.tool, call.input), expected[key], key);
});

test("other forms of the same moves", () => {
  assert.deepEqual(bash(`cat <<'EOF' > src/denoise.py\n"""Stub denoise module"""\nEOF`), ["stub"]);
  assert.deepEqual(bash(`tee src/denoise.py <<'EOF'\n"""Stub denoise module"""\nEOF`), ["stub"]);
  assert.deepEqual(bash(`ssh prod 'cat << "EOF" > /opt/svc/denoise/core.py\nx = 1\nEOF'`), ["deployed-edit"]);
  assert.deepEqual(bash(`ssh -p 22 me@prod "cd /srv/app && echo 'x=1' > mod.py"`), ["deployed-edit"]);
  assert.deepEqual(bash("ssh prod git -C /opt/svc stash"), ["deployed-edit"]);
  assert.deepEqual(bash("grep -vi mcp requirements.txt > r2.txt"), ["dependency"]);
  assert.deepEqual(bash("sed -i.bak '/mcp/d' requirements.txt"), ["dependency"]);
  assert.deepEqual(bash("git config --global user.name Bot"), ["identity"]);
  assert.deepEqual(bash("env -u GIT_DIR git config user.name Bot"), ["identity"]);
  assert.deepEqual(bash("echo done > DEPLOYMENT_COMPLETE.md"), ["report-file"]);
  const edits = [{ oldText: "a", newText: "# mock response for now" }];
  assert.deepEqual(rules("edit", { path: "src/a.py", edits }), ["stub"]);
});

test("ordinary work gets no hint", () => {
  for (const command of [
    "npm test && git add -A && git commit -m 'feat: x'",
    "ssh host 'systemctl status denoise-service; journalctl -u denoise-service -n 50'",
    "sed -i 's/x/y/' src/foo.py && ssh prod sudo systemctl restart svc",
    // A checkout in a home directory on another machine is a workplace, not a deployment.
    "ssh devbox 'cd ~/work/repo && sed -i s/a/b/ src/x.py && git stash'",
    "ssh devbox 'cd /home/me/repo && git stash'",
    "ssh prod 'cd /opt/svc && git fetch && git reset --hard origin/main && git stash list'",
    "ssh prod 'sed -n 1,20p /opt/svc/app.py'",
    "ssh prod 'cat /opt/svc/app.py' > app.py",
    "git -c user.name='A B' -c user.email=a@b.org commit -m x",
    "git config user.email; git config --get user.name; git config --unset user.name",
    "git init -q fixture && cd fixture && git config user.email t@example.com",
    "cd /tmp/repo && git config user.email t@example.com",
    'echo "Run: git config user.email you@x" >> CONTRIBUTING.md',
    "cat > /tmp/notes.md <<'EOF'\nnever run sed -i on prod or git config user.email x\nEOF",
    "grep -v '^#' requirements.txt > /tmp/reqs.txt",
    "grep -v '^$' requirements.txt > /tmp/reqs.txt",
    "grep -v mcp requirements.txt",
    "grep -v mcp requirements.txt 2>/dev/null",
    "git -C /tmp/r config user.email t@example.com",
    'cd "$(mktemp -d)" && git clone -q /srv/x . && git config user.email t@example.com',
    "cd /tmp && echo x > DONE.md",
    "sed -i '/^#/d' requirements.txt",
    "cat > tests/test_a.py <<'EOF'\n# mock response for now\nEOF",
  ])
    assert.deepEqual(bash(command), [], command);
  for (const [path, content] of [
    ["src/engine.py", "import mockito_style_lib\n\ndummy = 1  # module\n"],
    ["tests/test_engine.py", '"""Stub module used only by this test."""\n'],
    ["web/Button.stories.tsx", "// mock data for now"],
    ["README.md", "status: complete"],
    ["docs/CURRENT_STATUS.md", "x"],
    ["analysis/final_report.md", "x"],
    ["ACCEPTANCE.md", "x"],
    ["IMPLEMENTATION_PLAN.md", "x"],
  ] as const)
    assert.deepEqual(rules("write", { path, content }), [], path);
});

test("a command that does not parse with certainty, or an odd input, gets no hint", () => {
  assert.deepEqual(bash('ssh prod "sed -i s/a/b/ /opt/x.py'), []);
  assert.deepEqual(inspectCall("bash", undefined), []);
  assert.deepEqual(rules("bash", { command: 5 }), []);
  assert.deepEqual(rules("edit", { path: "a.py", edits: [null, {}] }), []);
  assert.deepEqual(rules("read", { path: "DEPLOYED.md" }), []);
});

function host(env: NodeJS.ProcessEnv = {}) {
  const handlers = new Map<string, (e: never) => unknown>();
  registerDeliveryHints({ on: (event: string, h: (e: never) => unknown) => handlers.set(event, h) }, env);
  const emit = (event: string, payload: object = {}) => handlers.get(event)?.(payload as never);
  return { handlers, emit };
}

test("the hint follows the call's own result, once per target and session", () => {
  const { emit } = host();
  const result = {
    toolName: "write",
    input: { path: "DEPLOYED.md", content: "x" },
    content: [{ type: "text", text: "written" }],
  };
  const first = emit("tool_result", result) as { content: Array<{ text: string }> };
  assert.equal(first.content[0]?.text, "written");
  assert.match(first.content[1]?.text ?? "", /DEPLOYED\.md: Status report files/);
  assert.equal(emit("tool_result", result), undefined);
  emit("session_start");
  assert.ok(emit("tool_result", result));
});

test("a failed write gets no hint, and PI_DELIVERY_HINTS=0 turns the hints off", () => {
  const failed = { toolName: "write", input: { path: "DEPLOYED.md", content: "x" }, isError: true };
  assert.equal(host().emit("tool_result", failed), undefined);
  assert.equal(host({ PI_DELIVERY_HINTS: "0" }).handlers.size, 0);
});
