import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHECKS_PENDING_GUIDANCE,
  LONG_REMOTE_GUIDANCE,
  SECRET_GUIDANCE,
  guidanceForBashResult,
  isForegroundLongRemoteJob,
  printsSecretFile,
  registerUnstuckGuidance,
} from "../../src/guard/unstuckGuidance.ts";

test("long ssh jobs: only a build or test run on the remote host counts", () => {
  for (const c of [
    'ssh beast "cd p && mvn -q package"',
    "ssh beast 'pytest -x'",
    "ssh -o BatchMode=yes -p 22 beast 'cargo test'",
    "cd x && ssh beast make",
    "ssh beast 'python3 -m pytest tests'",
  ])
    assert.ok(isForegroundLongRemoteJob(c), c);
  for (const c of [
    "ssh beast 'which pytest'",
    "ssh beast 'ls make'",
    "ssh beast 'cat Makefile'",
    "ssh beast 'nohup mvn package > log 2>&1 &'",
    "ssh beast 'tmux new -d make'",
    "ssh beast uptime",
    "ssh make uptime",
    "mvn package",
    "echo 'ssh beast make'",
    "ssh beast 'unterminated",
  ])
    assert.equal(isForegroundLongRemoteJob(c), false, c);
});

test("secrets: printing a credentials file counts; templates, patterns and value-free output do not", () => {
  for (const c of [
    "cat ~/.config/herdr-engineering/secrets/GH_TOKEN",
    "cat ~/.aws/credentials",
    "grep token ~/.config/gh/hosts.yml",
    "cat .env",
    "cd app && head -5 config/prod.env",
    "sudo cat .env.production",
    "cat .env 2>/dev/null",
  ])
    assert.ok(printsSecretFile(c), c);
  for (const c of [
    "cat .env.example",
    "cat config/.env.sample",
    "grep -rn '.env' src",
    "grep -c KEY .env",
    "grep -q KEY .env",
    "cat .env > /tmp/copy",
    "cat .env | wc -l",
    "TOKEN=$(cat .env)",
    "echo 'cat .env'",
    "cat <<'EOF'\ncat .env\nEOF",
    "ls ~/.config/herdr-engineering/secrets/",
    "cat src/env.ts",
  ])
    assert.equal(printsSecretFile(c), false, c);
});

test("result guidance: pending checks, rejected flags, timed-out ssh jobs, printed secrets", () => {
  const failed = (text: string, code: number) => `${text}\n\nCommand exited with code ${code}`;
  assert.equal(
    guidanceForBashResult("gh pr checks 12", failed("build pending", 8), true),
    CHECKS_PENDING_GUIDANCE.replace("<n>", "12"),
  );
  assert.equal(guidanceForBashResult("gh pr checks 12", failed("build fail", 1), true), undefined);
  assert.equal(guidanceForBashResult("echo 'gh pr checks 12'; false", failed("", 8), true), undefined);
  assert.match(
    guidanceForBashResult("tool sub --foo", failed("unknown option: --foo", 2), true) ?? "",
    /^`tool` rejected an argument\. Read its `--help`/,
  );
  assert.equal(guidanceForBashResult("cat notes.txt", "this file mentions unknown option", false), undefined);
  assert.equal(guidanceForBashResult("a --x && b --y", failed("unknown option", 2), true), undefined);
  assert.equal(
    guidanceForBashResult("ssh beast 'mvn verify'", "Command timed out after 600 seconds", true),
    LONG_REMOTE_GUIDANCE,
  );
  assert.equal(guidanceForBashResult("ssh beast 'mvn verify'", "BUILD SUCCESS", false), undefined);
  assert.equal(guidanceForBashResult("cat .env", "KEY=1", false), SECRET_GUIDANCE);
  assert.equal(guidanceForBashResult("cat .env", failed("No such file or directory", 1), true), undefined);
});

type Handler = (event: unknown) => { content: { text: string }[] } | undefined;

test("the note is appended to the result, keeping the original output", () => {
  let handler: Handler | undefined;
  registerUnstuckGuidance(
    {
      on: (_event, h) => {
        handler = h as Handler;
      },
    },
    {},
  );
  const event = {
    toolName: "bash",
    input: { command: "gh pr checks 3" },
    isError: true,
    content: [{ type: "text", text: "pending\n\nCommand exited with code 8" }],
  };
  const result = handler?.(event);
  assert.equal(result?.content.length, 2);
  assert.equal(result?.content[0]?.text, "pending\n\nCommand exited with code 8");
  assert.match(result?.content[1]?.text ?? "", /gh pr checks 3 --watch/);
  assert.equal(handler?.({ ...event, toolName: "read" }), undefined);
});

test("PI_UNSTUCK_GUIDANCE=0 registers nothing", () => {
  let registered = 0;
  registerUnstuckGuidance({ on: () => registered++ }, { PI_UNSTUCK_GUIDANCE: "0" });
  assert.equal(registered, 0);
});
