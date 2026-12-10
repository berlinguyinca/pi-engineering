/**
 * "Unstuck" guidance for bash calls: short notes that steer the model away from
 * failure loops seen in real sessions. Every note is guidance; none blocks or
 * rewrites a call. (The repeated-identical-call note lives in toolCallGuard.ts.)
 *
 *   - Before the call (`tool_call`): docker while the local socket is absent, and
 *     a long build/test run in the foreground over ssh. A `tool_call` handler can
 *     only block or edit the input, so the note is queued with `pi.sendMessage(..,
 *     { deliverAs: "steer" })`, which Pi delivers before the model's next request.
 *     Each is sent once per session.
 *   - After the call (`tool_result`, the same mechanism as src/remoteDocker's
 *     guidance): `gh pr checks` exit 8, "read --help first" after a bad flag, and
 *     a command that printed a secret.
 *
 * PI_UNSTUCK_GUIDANCE=0 turns all of it off.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { unstuckGuidanceEnabled } from "./toolCallGuard.ts";

export const DOCKER_GUIDANCE =
  "Local Docker is not running on this host (no docker socket) and must not be started here. Run the Docker build/test on the Slurm cluster instead: `pe-remote-docker run --test '<test command>'`.";
export const LONG_REMOTE_GUIDANCE =
  "Run long remote jobs detached (`ssh host 'nohup cmd > log 2>&1 &'`) and wait on the log once; foreground runs hit the 600 s tool timeout.";
export const CHECKS_PENDING_GUIDANCE =
  "exit 8 = checks still pending, not failed; wait once with `gh pr checks <n> --watch`.";
export const SECRET_GUIDANCE = "Do not print secrets; use them by name via `herdr-eng secret run`.";

const SEGMENT_SPLIT = /&&|\|\||[;|\n]/;

/** `docker` or `docker-compose` (so `docker compose|build|run|test ...`) as the command word of a segment. */
const DOCKER_COMMAND = /^(?:[A-Za-z_]\w*=\S*\s+|sudo\s+|time\s+)*docker(?:-compose)?(?=\s|$)/;
export function invokesDocker(command: string): boolean {
  return command.split(/&&|\|\||[;|\n(]/).some((seg) => DOCKER_COMMAND.test(seg.trim()));
}

/**
 * True when no local Docker endpoint exists: a `unix://` DOCKER_HOST whose file
 * is missing, or none of the usual socket paths present. A tcp:// or ssh://
 * DOCKER_HOST is a remote daemon, so local Docker is not "absent".
 */
export function localDockerSocketAbsent(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): boolean {
  const host = env.DOCKER_HOST?.trim();
  if (host) {
    if (host.startsWith("unix://")) return !exists(host.slice("unix://".length));
    return false;
  }
  const home = env.HOME ?? homedir();
  return ![
    "/var/run/docker.sock",
    join(home, ".docker/run/docker.sock"),
    join(home, ".colima/default/docker.sock"),
    join(home, ".rd/docker.sock"),
  ].some(exists);
}

const LONG_JOB = /\b(?:mvn|gradle|gradlew|cargo\s+(?:build|test)|npm\s+(?:run\s+)?test|pytest|make)\b/;
const DETACHED = /\b(?:nohup|tmux|screen|setsid|disown)\b|(?<!&)&['"\s]*$/;

/** `ssh <host> "<long build/test>"` run in the foreground. */
export function isForegroundLongRemoteJob(command: string): boolean {
  const c = command.trim().replace(/^(?:time\s+)?/, "");
  if (!/^ssh\s/.test(c)) return false;
  return LONG_JOB.test(c) && !DETACHED.test(c);
}

const SENSITIVE_PATH =
  /\.config\/herdr-engineering\/secrets\/|\.aws\/credentials\b|\.config\/gh\/hosts\.yml\b|\.pi\/agent\/models\.json\b|(?:^|[\s/'"])(?:[\w.-]*\.env|\.env(?:\.[\w-]+)?)(?=$|[\s'";|&)])/;
const PRINTER = /\b(?:cat|bat|less|more|head|tail|tac|nl|xxd|od|strings|sed|awk|grep|rg|jq|yq|cut|echo|printf)\b/;

/** A command that prints a secret file's content. */
export function printsSecretFile(command: string): boolean {
  return command.split(SEGMENT_SPLIT).some((seg) => PRINTER.test(seg) && SENSITIVE_PATH.test(seg));
}

const BAD_FLAG = /invalid choice|unrecognized arguments|unknown option|No such option/i;

/** `gh pr checks`, `git commit`, ... : the command words before the first flag or argument-looking token. */
function commandWords(command: string): string {
  const seg = command.split(SEGMENT_SPLIT)[0] ?? command;
  const words: string[] = [];
  for (const w of seg.trim().split(/\s+/)) {
    if (w.startsWith("-") || w.includes("=") || /["'$<>]/.test(w) || words.length >= 3) break;
    words.push(w);
  }
  return words.join(" ") || "<cmd>";
}

/** Guidance to append to a finished bash call's result, or undefined. */
export function guidanceForBashResult(command: string, output: string): string | undefined {
  const notes: string[] = [];
  if (/\bgh\s+pr\s+checks\b/.test(command) && /Command exited with code 8\b/.test(output)) {
    const n = /\bgh\s+pr\s+checks\s+(?:\S+\s+)*?#?(\d+)\b/.exec(command)?.[1];
    notes.push(n ? CHECKS_PENDING_GUIDANCE.replace("<n>", n) : CHECKS_PENDING_GUIDANCE);
  }
  if (/Command exited with code [1-9]/.test(output) && BAD_FLAG.test(output))
    notes.push(`Read \`${commandWords(command)} --help\` before retrying; never guess flags.`);
  if (printsSecretFile(command)) notes.push(SECRET_GUIDANCE);
  return notes.length ? notes.join("\n") : undefined;
}

interface UnstuckHost {
  on(event: "tool_call", handler: (event: { toolName: string; input: unknown }) => unknown): unknown;
  on(
    event: "tool_result",
    handler: (event: { toolName: string; input: unknown; content?: unknown[] }) => unknown,
  ): unknown;
  sendMessage(
    message: { customType: string; content: string; display: boolean },
    options?: { deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void;
}

export function registerUnstuckGuidance(
  pi: UnstuckHost,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): void {
  if (!unstuckGuidanceEnabled(env)) return;
  const sent = new Set<string>();
  const steer = (kind: string, content: string) => {
    if (sent.has(kind)) return;
    sent.add(kind);
    try {
      pi.sendMessage({ customType: `pi-engineering:unstuck-${kind}`, content, display: true }, { deliverAs: "steer" });
    } catch {
      // Guidance must never break a tool call.
    }
  };

  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash") return undefined;
    const command = (event.input as { command?: unknown } | undefined)?.command;
    if (typeof command !== "string") return undefined;
    if (invokesDocker(command) && localDockerSocketAbsent(env, exists)) steer("docker", DOCKER_GUIDANCE);
    if (isForegroundLongRemoteJob(command)) steer("long-remote", LONG_REMOTE_GUIDANCE);
    return undefined;
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash") return undefined;
    const command = (event.input as { command?: unknown } | undefined)?.command;
    if (typeof command !== "string") return undefined;
    const content = (event.content ?? []) as { type?: string; text?: string }[];
    const output = content.map((part) => (part?.type === "text" ? (part.text ?? "") : "")).join("\n");
    const note = guidanceForBashResult(command, output);
    if (!note) return undefined;
    return { content: [...content, { type: "text", text: `\n\n${note}` }] };
  });
}
