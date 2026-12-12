/**
 * Auto-trigger for `pe-remote-docker`: guide, never block.
 *
 * - `tool_result` (bash): when a failed (isError) bash command ran the local docker client and the output shows
 *   Docker is unavailable, append a guidance block to the result. The call itself is never refused or rewritten.
 * - `before_agent_start`: when the prompt is about building/testing Docker images or containers and a
 *   local probe (`docker info`, 3 s timeout; it only queries, it starts nothing) says Docker is definitely
 *   unavailable, return an advisory message, at most once per session. Definite probe results are cached; a timeout
 *   or odd failure is re-probed after 5 minutes.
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

/**
 * "available" and "unavailable" are definite (cached for the session); "unknown" (timeout, hang, odd failure such
 * as permission denied) is never trusted and is re-probed after PROBE_TTL_MS. Plain booleans are accepted from
 * custom probes: true is "available", false "unavailable".
 */
export type DockerState = "available" | "unavailable" | "unknown";
export type DockerProbe = () => Promise<DockerState | boolean>;

/** How long an "unknown" probe outcome is remembered before probing again. */
export const PROBE_TTL_MS = 5 * 60_000;

/**
 * Run `docker info` locally (it only queries). Success is available; a missing binary or a daemon/socket that is
 * absent is unavailable; a timeout or any other failure is unknown.
 */
export function probeLocalDocker(timeoutMs = 3000, env: NodeJS.ProcessEnv = process.env): Promise<DockerState> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (state: DockerState) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(state);
    };
    const child = spawn("docker", ["info"], { stdio: ["ignore", "ignore", "pipe"], env });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 4096) stderr += d.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done("unknown");
    }, timeoutMs);
    child.on("error", (err: NodeJS.ErrnoException) => done(err.code === "ENOENT" ? "unavailable" : "unknown"));
    child.on("close", (code) =>
      done(code === 0 ? "available" : dockerUnavailableInOutput(stderr) ? "unavailable" : "unknown"),
    );
  });
}

export interface RemoteDockerGuidanceOptions {
  probe?: DockerProbe;
  env?: NodeJS.ProcessEnv;
  /** Clock for the unknown-outcome TTL (tests). */
  now?: () => number;
}

export function registerRemoteDockerGuidance(pi: ExtensionAPI, options: RemoteDockerGuidanceOptions = {}): void {
  const env = options.env ?? process.env;
  if (/^(0|false|off|no)$/i.test(env.PI_ENG_REMOTE_DOCKER_GUIDANCE ?? "")) return;
  const probe = options.probe ?? (() => probeLocalDocker(3000, env));
  const now = options.now ?? Date.now;
  let definite: Promise<"available" | "unavailable"> | undefined;
  let unknownAt: number | undefined;
  let advised = false;
  const dockerState = async (): Promise<DockerState> => {
    if (definite) return definite;
    if (unknownAt !== undefined && now() - unknownAt < PROBE_TTL_MS) return "unknown";
    const raw = await probe().catch((): DockerState => "unknown");
    const state: DockerState = raw === true ? "available" : raw === false ? "unavailable" : raw;
    if (state === "unknown") unknownAt = now();
    else definite = Promise.resolve(state);
    return state;
  };

  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash" || !event.isError) return;
    const command = (event.input as { command?: unknown }).command;
    if (typeof command !== "string" || !invokesDocker(command)) return;
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    if (!dockerUnavailableInOutput(text)) return;
    // Output text only decides whether to append guidance; it never changes what the probe knows.
    return { content: [...event.content, { type: "text" as const, text: `\n\n${REMOTE_DOCKER_TOOL_GUIDANCE}` }] };
  });

  pi.on("before_agent_start", async (event) => {
    if (advised || event.messageType !== "user" || !isDockerBuildPrompt(event.prompt)) return;
    if ((await dockerState()) !== "unavailable") return;
    advised = true; // once per session: later docker-ish prompts are not nagged
    return {
      message: {
        customType: "pi-engineering:remote-docker",
        content: REMOTE_DOCKER_PROMPT_GUIDANCE,
        display: true,
      },
    };
  });
}
