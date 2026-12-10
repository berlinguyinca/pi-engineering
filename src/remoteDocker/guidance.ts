/**
 * Auto-trigger for `pe-remote-docker`: guide, never block.
 *
 * - `tool_result` (bash): when the command ran docker/compose/buildx and the output shows Docker
 *   is unavailable, append a guidance block to the result. The call itself is never refused or rewritten.
 * - `before_agent_start`: when the prompt is about building/testing Docker images or containers and a
 *   once-per-session local probe (`docker info`, 3 s timeout; it only queries, it starts nothing) says Docker
 *   is unavailable, return an advisory message.
 *
 * Event shapes: pi-coding-agent `dist/core/extensions/types.d.ts` (`BashToolResultEvent`, `ToolResultEventResult`,
 * `BeforeAgentStartUserEvent`, `BeforeAgentStartEventResult`).
 * `PI_ENG_REMOTE_DOCKER_GUIDANCE=0` turns it off.
 */
import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  REMOTE_DOCKER_PROMPT_GUIDANCE,
  REMOTE_DOCKER_TOOL_GUIDANCE,
  dockerUnavailableInOutput,
  invokesDocker,
  isDockerBuildPrompt,
} from "./classify.ts";

export type DockerProbe = () => Promise<boolean>;

/** True when `docker info` succeeds within the timeout. Missing binary, hang or non-zero exit all mean unavailable. */
export function probeLocalDocker(timeoutMs = 3000, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const child = spawn("docker", ["info"], { stdio: "ignore", env });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done(false);
    }, timeoutMs);
    child.on("error", () => done(false));
    child.on("exit", (code) => done(code === 0));
  });
}

export interface RemoteDockerGuidanceOptions {
  probe?: DockerProbe;
  env?: NodeJS.ProcessEnv;
}

export function registerRemoteDockerGuidance(pi: ExtensionAPI, options: RemoteDockerGuidanceOptions = {}): void {
  const env = options.env ?? process.env;
  if (/^(0|false|off|no)$/i.test(env.PI_ENG_REMOTE_DOCKER_GUIDANCE ?? "")) return;
  const probe = options.probe ?? (() => probeLocalDocker(3000, env));
  let probed: Promise<boolean> | undefined;
  let advised = 0;
  const dockerAvailable = () => {
    probed ??= probe().catch(() => false);
    return probed;
  };

  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash") return;
    const command = (event.input as { command?: unknown }).command;
    if (typeof command !== "string" || !invokesDocker(command)) return;
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    if (!dockerUnavailableInOutput(text)) return;
    // The session now knows local Docker is down; no probe needed for later prompts.
    probed = Promise.resolve(false);
    return { content: [...event.content, { type: "text" as const, text: `\n\n${REMOTE_DOCKER_TOOL_GUIDANCE}` }] };
  });

  pi.on("before_agent_start", async (event) => {
    if (event.messageType !== "user" || !isDockerBuildPrompt(event.prompt)) return;
    if (await dockerAvailable()) return;
    return {
      message: {
        customType: "pi-engineering:remote-docker",
        content: REMOTE_DOCKER_PROMPT_GUIDANCE,
        display: advised++ === 0,
      },
    };
  });
}
