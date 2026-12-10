import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CHECKS_PENDING_GUIDANCE,
  DOCKER_GUIDANCE,
  LONG_REMOTE_GUIDANCE,
  SECRET_GUIDANCE,
  guidanceForBashResult,
  invokesDocker,
  isForegroundLongRemoteJob,
  localDockerSocketAbsent,
  printsSecretFile,
  registerUnstuckGuidance,
} from "../../src/guard/unstuckGuidance.ts";

/** A minimal in-process host: records handlers and queued messages. */
function host() {
  const handlers = new Map<string, (event: never) => unknown>();
  const messages: Array<{ content: string; deliverAs?: string }> = [];
  return {
    handlers,
    messages,
    on(event: string, handler: (event: never) => unknown) {
      handlers.set(event, handler);
    },
    sendMessage(message: { content: string }, options?: { deliverAs?: string }) {
      messages.push({ content: message.content, deliverAs: options?.deliverAs });
    },
  };
}

test("docker socket detection uses real files", () => {
  const dir = mkdtempSync(join(tmpdir(), "unstuck-"));
  try {
    const sock = join(dir, "docker.sock");
    assert.equal(localDockerSocketAbsent({ DOCKER_HOST: `unix://${sock}` }), true);
    writeFileSync(sock, "");
    assert.equal(localDockerSocketAbsent({ DOCKER_HOST: `unix://${sock}` }), false);
    assert.equal(localDockerSocketAbsent({ DOCKER_HOST: "tcp://remote:2375" }), false);
    assert.equal(
      localDockerSocketAbsent({ HOME: dir }, (p) => p === join(dir, ".colima/default/docker.sock")),
      false,
    );
    assert.equal(
      localDockerSocketAbsent({ HOME: dir }, () => false),
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("docker commands are recognised at command position only", () => {
  for (const c of ["docker build .", "cd x && docker compose up", "sudo docker run alpine", "docker-compose ps"])
    assert.ok(invokesDocker(c), c);
  for (const c of ["echo dockerfile", "ls docker/", "git log --grep docker"]) assert.equal(invokesDocker(c), false, c);
});

test("long ssh jobs: foreground is flagged, detached is not", () => {
  assert.ok(isForegroundLongRemoteJob('ssh beast "cd p && mvn -q package"'));
  assert.ok(isForegroundLongRemoteJob("ssh beast 'pytest -x'"));
  assert.ok(isForegroundLongRemoteJob("ssh -o BatchMode=yes beast 'cargo test'"));
  assert.equal(isForegroundLongRemoteJob("ssh beast 'nohup mvn package > log 2>&1 &'"), false);
  assert.equal(isForegroundLongRemoteJob("ssh beast 'tmux new -d make'"), false);
  assert.equal(isForegroundLongRemoteJob("ssh beast 'mvn package' &"), false);
  assert.equal(isForegroundLongRemoteJob("ssh beast uptime"), false);
  assert.equal(isForegroundLongRemoteJob("mvn package"), false);
});

test("result guidance: gh exit 8, bad flags, secrets", () => {
  assert.equal(
    guidanceForBashResult("gh pr checks 12", "build pending\n\nCommand exited with code 8"),
    CHECKS_PENDING_GUIDANCE.replace("<n>", "12"),
  );
  assert.equal(guidanceForBashResult("gh pr checks 12", "all good"), undefined);
  assert.match(
    guidanceForBashResult("gh pr checkz --foo", "unknown option: --foo\n\nCommand exited with code 2") ?? "",
    /Read `gh pr checkz --help` before retrying; never guess flags\./,
  );
  assert.equal(guidanceForBashResult("cat notes.txt", "this file mentions unknown option"), undefined);
  for (const c of [
    "cat ~/.config/herdr-engineering/secrets/GH_TOKEN",
    "cat ~/.aws/credentials",
    "grep token ~/.config/gh/hosts.yml",
    "cat .env",
    "jq . ~/.pi/agent/models.json",
  ]) {
    assert.ok(printsSecretFile(c), c);
    assert.equal(guidanceForBashResult(c, "x"), SECRET_GUIDANCE, c);
  }
  assert.equal(printsSecretFile("ls ~/.config/herdr-engineering/secrets/"), false);
  assert.equal(printsSecretFile("herdr-eng secret run --env T=GH_TOKEN -- gh auth status"), false);
});

test("registered hooks steer before a docker or long ssh call, once, and never block", () => {
  const pi = host();
  registerUnstuckGuidance(pi as never, { HOME: "/nonexistent-home" }, () => false);
  const call = pi.handlers.get("tool_call") as (e: unknown) => unknown;
  assert.equal(call({ toolName: "bash", input: { command: "docker build ." } }), undefined);
  assert.equal(call({ toolName: "bash", input: { command: "docker ps" } }), undefined);
  assert.equal(call({ toolName: "bash", input: { command: 'ssh beast "mvn verify"' } }), undefined);
  assert.equal(call({ toolName: "read", input: { path: "docker" } }), undefined);
  assert.deepEqual(
    pi.messages.map((m) => [m.content, m.deliverAs]),
    [
      [DOCKER_GUIDANCE, "steer"],
      [LONG_REMOTE_GUIDANCE, "steer"],
    ],
  );
});

test("no docker steer when the socket exists", () => {
  const pi = host();
  registerUnstuckGuidance(pi as never, { HOME: "/h" }, (p) => p === "/var/run/docker.sock");
  (pi.handlers.get("tool_call") as (e: unknown) => unknown)({ toolName: "bash", input: { command: "docker ps" } });
  assert.equal(pi.messages.length, 0);
});

test("tool_result appends guidance to the bash content, keeping the original", () => {
  const pi = host();
  registerUnstuckGuidance(pi as never, {}, () => true);
  const result = (pi.handlers.get("tool_result") as (e: unknown) => { content: { text: string }[] } | undefined)({
    toolName: "bash",
    input: { command: "gh pr checks 3" },
    content: [{ type: "text", text: "pending\n\nCommand exited with code 8" }],
  });
  assert.equal(result?.content.length, 2);
  assert.match(result?.content[0]?.text ?? "", /pending/);
  assert.match(result?.content[1]?.text ?? "", /gh pr checks 3 --watch/);
});

test("PI_UNSTUCK_GUIDANCE=0 registers nothing", () => {
  const pi = host();
  registerUnstuckGuidance(pi as never, { PI_UNSTUCK_GUIDANCE: "0" });
  assert.equal(pi.handlers.size, 0);
});
