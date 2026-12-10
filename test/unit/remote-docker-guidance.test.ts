import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { dockerUnavailableInOutput, invokesDocker, isDockerBuildPrompt } from "../../src/remoteDocker/classify.ts";
import { PROBE_TTL_MS, probeLocalDocker, registerRemoteDockerGuidance } from "../../src/remoteDocker/guidance.ts";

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
    'echo "x;y" && docker ps',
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
    "ssh gpu01 docker ps",
    "ssh gpu01 'cd x; docker build .'",
    'ssh gpu01 "docker run x"',
    "scp a b:docker",
    'echo "docker ps"',
  ]) {
    assert.ok(!invokesDocker(c), c);
  }
});

test("dockerUnavailableInOutput matches the real failure texts and not normal output", () => {
  for (const o of [
    "bash: docker: command not found",
    "zsh: command not found: docker",
    "Cannot connect to the Docker daemon at unix:///Users/u/.colima/default/docker.sock. Is the docker daemon running?",
    'Get "http://docker.sock/v1.47/info": dial unix /var/run/docker.sock: connect: no such file or directory',
    "FATA[0000] colima is not running",
    "failed to connect to the docker API at unix:///var/run/docker.sock",
    "docker-compose: command not found",
  ]) {
    assert.ok(dockerUnavailableInOutput(o), o);
  }
  for (const o of [
    "error during connect: remote registry reset",
    "Successfully built abc123",
    "Step 1/3 : FROM alpine",
    "test failed: expected 42 got 41",
    "",
  ]) {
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
  const text = [{ type: "text", text: "docker: command not found" }];
  assert.equal(
    handlers.tool_result({ ...base, toolName: "bash", input: { command: "ssh h docker ps" }, content: text }),
    undefined,
    "remote docker is not local docker",
  );
  assert.equal(
    handlers.tool_result({
      ...base,
      isError: false,
      toolName: "bash",
      input: { command: "docker logs c" },
      content: text,
    }),
    undefined,
    "successful commands whose output merely mentions the text are left alone",
  );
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

test("before_agent_start: advises only for docker prompts when definitely unavailable, once per session", async () => {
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
  assert.equal(
    await handlers.before_agent_start({ messageType: "user", prompt: "docker compose test again" }),
    undefined,
  );
  assert.equal(probes, 1);
  assert.equal(await handlers.before_agent_start({ messageType: "custom", message: {} }), undefined);
});

test("probe: a timeout (unknown) is not cached and not advised; re-probed after the TTL; definite results stick", async () => {
  let clock = 0;
  const results: Array<"unknown" | "unavailable" | "available"> = ["unknown", "unavailable"];
  let probes = 0;
  const { handlers, pi } = fakePi();
  registerRemoteDockerGuidance(pi, {
    probe: async () => results[probes++] ?? "unavailable",
    env: {},
    now: () => clock,
  });
  const ask = () => handlers.before_agent_start({ messageType: "user", prompt: "build the docker image" });
  assert.equal(await ask(), undefined, "unknown does not advise");
  clock += PROBE_TTL_MS - 1;
  assert.equal(await ask(), undefined);
  assert.equal(probes, 1, "still inside the TTL: no re-probe");
  clock += 2;
  assert.ok(await ask(), "after the TTL the daemon is probed again and found absent");
  assert.equal(probes, 2);
  const ok = fakePi();
  let okProbes = 0;
  registerRemoteDockerGuidance(ok.pi, { probe: async () => (okProbes++ === 0 ? "available" : "unavailable"), env: {} });
  for (let i = 0; i < 3; i++)
    assert.equal(
      await ok.handlers.before_agent_start({ messageType: "user", prompt: "build the docker image" }),
      undefined,
    );
  assert.equal(okProbes, 1, "a definite result is cached for the session");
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

test("tool_result text never changes what the probe knows", async () => {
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
    isError: true,
    input: { command: "docker ps" },
    content: [{ type: "text", text: "docker: command not found" }],
  });
  assert.equal(await handlers.before_agent_start({ messageType: "user", prompt: "build the docker image" }), undefined);
  assert.equal(probes, 1, "the probe, not output text, decides");
});

test("probeLocalDocker reports unavailable when there is no docker binary on PATH (starts nothing)", async () => {
  const empty = mkdtempSync(`${tmpdir()}/pe-rd-nopath-`);
  assert.equal(await probeLocalDocker(3000, { PATH: empty }), "unavailable");
});

test("probeLocalDocker: hang is unknown, daemon-absent stderr is unavailable, exit 0 is available", async () => {
  const bin = mkdtempSync(`${tmpdir()}/pe-rd-fakebin-`);
  const fake = (body: string) => {
    writeFileSync(`${bin}/docker`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return { PATH: `${bin}:/usr/bin:/bin` };
  };
  assert.equal(await probeLocalDocker(300, fake("sleep 5")), "unknown");
  assert.equal(await probeLocalDocker(3000, fake("echo 'permission denied' >&2; exit 1")), "unknown");
  assert.equal(
    await probeLocalDocker(
      3000,
      fake("echo 'Cannot connect to the Docker daemon at unix:///x. Is the docker daemon running?' >&2; exit 1"),
    ),
    "unavailable",
  );
  assert.equal(await probeLocalDocker(3000, fake("exit 0")), "available");
});
