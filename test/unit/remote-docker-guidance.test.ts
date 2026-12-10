import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { dockerUnavailableInOutput, invokesDocker, isDockerBuildPrompt } from "../../src/remoteDocker/classify.ts";
import { probeLocalDocker, registerRemoteDockerGuidance } from "../../src/remoteDocker/guidance.ts";

test("invokesDocker recognises docker, compose, buildx and sudo, not look-alikes", () => {
  for (const c of [
    "docker build .",
    "cd x && docker compose up",
    "docker-compose up -d",
    "docker buildx build .",
    "sudo docker ps",
    "FOO=1 true; docker run x",
    "echo hi | docker load",
    "(docker info)",
  ]) {
    assert.ok(invokesDocker(c), c);
  }
  for (const c of [
    "ls",
    "cat Dockerfile",
    "git commit -m 'docker fix'",
    "echo mydocker",
    "pe-remote-docker run",
    "npm run docker-build",
  ]) {
    assert.ok(!invokesDocker(c), c);
  }
});

test("dockerUnavailableInOutput matches the real failure texts and not normal output", () => {
  for (const o of [
    "bash: docker: command not found",
    "zsh: command not found: docker",
    "Cannot connect to the Docker daemon at unix:///Users/u/.colima/default/docker.sock. Is the docker daemon running?",
    'error during connect: Get "http://docker.sock/v1.47/info": dial unix /var/run/docker.sock: connect: no such file or directory',
    "FATA[0000] colima is not running",
    "failed to connect to the docker API at unix:///var/run/docker.sock",
    "docker-compose: command not found",
  ]) {
    assert.ok(dockerUnavailableInOutput(o), o);
  }
  for (const o of ["Successfully built abc123", "Step 1/3 : FROM alpine", "test failed: expected 42 got 41", ""]) {
    assert.ok(!dockerUnavailableInOutput(o), o);
  }
});

test("isDockerBuildPrompt", () => {
  for (const p of [
    "build the docker image and test it",
    "Run the Dockerfile smoke test",
    "verify docker compose up works",
    "does the container image build in CI?",
  ]) {
    assert.ok(isDockerBuildPrompt(p), p);
  }
  for (const p of ["fix the typo in README", "refactor the parser", "what is a dockerfile"])
    assert.ok(!isDockerBuildPrompt(p), p);
});

// A minimal pi: the extension only registers handlers, so collect them and call them with the documented event shapes.
function fakePi() {
  type Handler = (event: any, ctx?: any) => any;
  const handlers = {} as { tool_result: Handler; before_agent_start: Handler };
  return {
    handlers,
    pi: {
      on: (name: string, h: (event: any) => any) => {
        (handlers as Record<string, Handler>)[name] = h;
      },
    } as any,
  };
}

test("tool_result: appends guidance for a failed docker call, leaves everything else alone, never blocks", () => {
  const { handlers, pi } = fakePi();
  registerRemoteDockerGuidance(pi, { probe: async () => true, env: {} });
  const base = { type: "tool_result", toolCallId: "1", isError: true, details: undefined };
  const failed = handlers.tool_result({
    ...base,
    toolName: "bash",
    input: { command: "docker build ." },
    content: [
      { type: "text", text: "Cannot connect to the Docker daemon at unix:///x. Is the docker daemon running?" },
    ],
  });
  assert.equal(failed.content.length, 2);
  assert.match(failed.content[1].text, /pe-remote-docker run --test/);
  assert.equal(failed.isError, undefined, "result is not rewritten beyond the appended text");
  assert.equal(
    handlers.tool_result({
      ...base,
      toolName: "bash",
      input: { command: "ls" },
      content: [{ type: "text", text: "docker: command not found" }],
    }),
    undefined,
  );
  assert.equal(
    handlers.tool_result({
      ...base,
      toolName: "bash",
      input: { command: "docker ps" },
      content: [{ type: "text", text: "CONTAINER ID" }],
    }),
    undefined,
  );
  assert.equal(
    handlers.tool_result({
      ...base,
      toolName: "read",
      input: { path: "x" },
      content: [{ type: "text", text: "docker: command not found" }],
    }),
    undefined,
  );
});

test("before_agent_start: advises only when the prompt is about docker AND the probe says unavailable; probes once", async () => {
  let probes = 0;
  const { handlers, pi } = fakePi();
  registerRemoteDockerGuidance(pi, {
    probe: async () => {
      probes++;
      return false;
    },
    env: {},
  });
  assert.equal(await handlers.before_agent_start({ messageType: "user", prompt: "fix the typo" }), undefined);
  assert.equal(probes, 0, "no probe for unrelated prompts");
  const first = await handlers.before_agent_start({
    messageType: "user",
    prompt: "build the docker image and run its tests",
  });
  assert.equal(first.message.customType, "pi-engineering:remote-docker");
  assert.equal(first.message.display, true);
  assert.match(first.message.content, /pe-remote-docker/);
  const second = await handlers.before_agent_start({ messageType: "user", prompt: "docker compose test again" });
  assert.equal(second.message.display, false);
  assert.equal(probes, 1);
  assert.equal(await handlers.before_agent_start({ messageType: "custom", message: {} }), undefined);
});

test("before_agent_start: silent when local docker works; kill switch registers nothing", async () => {
  const ok = fakePi();
  registerRemoteDockerGuidance(ok.pi, { probe: async () => true, env: {} });
  assert.equal(
    await ok.handlers.before_agent_start({ messageType: "user", prompt: "build the docker image" }),
    undefined,
  );
  const off = fakePi();
  registerRemoteDockerGuidance(off.pi, { probe: async () => false, env: { PI_ENG_REMOTE_DOCKER_GUIDANCE: "0" } });
  assert.deepEqual(Object.keys(off.handlers), []);
});

test("a failed bash docker call marks docker unavailable for later prompts without probing", async () => {
  let probes = 0;
  const { handlers, pi } = fakePi();
  registerRemoteDockerGuidance(pi, {
    probe: async () => {
      probes++;
      return true;
    },
    env: {},
  });
  handlers.tool_result({
    toolName: "bash",
    input: { command: "docker ps" },
    content: [{ type: "text", text: "docker: command not found" }],
  });
  assert.ok(await handlers.before_agent_start({ messageType: "user", prompt: "build the docker image" }));
  assert.equal(probes, 0);
});

test("probeLocalDocker reports unavailable when there is no docker binary on PATH (starts nothing)", async () => {
  const empty = mkdtempSync(`${tmpdir()}/pe-rd-nopath-`);
  assert.equal(await probeLocalDocker(3000, { PATH: empty }), false);
});
