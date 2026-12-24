/** What goal mode looks at after a turn: the operator's checks, the working tree and the session's evidence. */
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ArtifactStore } from "../artifacts/ArtifactStore.ts";
import { safeGit } from "../git/safeGit.ts";
import { redactSecrets } from "../platform/redact.ts";
import { CommandVerifier } from "../verify/Verifier.ts";
import { messageText, tailBytes } from "./evaluator.ts";
import type { CheckObservation } from "./types.ts";

export const CHECK_TAIL_BYTES = 4096;
const MAX_TOOL_RESULTS = 40;

export type CheckRunner = (
  cwd: string,
  commands: readonly string[],
  signal: AbortSignal,
) => Promise<CheckObservation[]>;

/** Run the operator's commands in order, one at a time, through the verifier. All of them run. */
export function verifierCheckRunner(artifacts: (cwd: string) => Promise<Pick<ArtifactStore, "put">>): CheckRunner {
  const verifier = new CommandVerifier();
  return async (cwd, commands, signal) => {
    if (commands.length === 0) return [];
    // Storing the full log is best effort: a check's verdict must not depend on it.
    const store = await artifacts(cwd).catch(() => undefined);
    const logs: string[] = [];
    const recording = {
      put: async (category: string, id: string, content: string, summary: string) => {
        logs.push(content);
        return (await store?.put(category, id, content, summary).catch(() => undefined)) ?? { uri: "" };
      },
    } as unknown as ArtifactStore;
    const profile = {
      name: "goal",
      stages: commands.map((command, i) => ({
        name: `check-${i + 1}`,
        command: "sh",
        args: ["-c", command],
        required: true,
      })),
    };
    const outcome = await verifier.run(cwd, profile, recording, { signal, exhaustive: true });
    return outcome.stages.map((stage, i) => ({
      command: commands[i] as string,
      exit_code: stage.exitCode,
      artifact_uri: stage.artifactUri,
      // Redact before cutting, so a secret split by the cut is still recognised.
      tail: tailBytes(redactSecrets(logs[i] ?? ""), CHECK_TAIL_BYTES),
    }));
  };
}

/**
 * The top of the checkout that holds `cwd`, or `cwd` itself outside one. Reads
 * the file system only: session start must not wait for a git process.
 */
export function enclosingCheckout(cwd: string): string {
  let dir = resolve(cwd);
  try {
    dir = realpathSync(dir);
  } catch {
    // Not there (yet): use it as given.
  }
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (at === dirname(at)) return dir;
  }
}

/** Commit, changed files and their content, without the runtime's own state. Undefined outside a repository. */
export async function treeFingerprint(cwd: string, signal: AbortSignal): Promise<string | undefined> {
  const hash = createHash("sha256");
  for (const args of [
    ["rev-parse", "HEAD"],
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ":/", ":(top,exclude).pi-eng"],
    ["diff", "HEAD", "--", ":/", ":(top,exclude).pi-eng"],
  ]) {
    const result = await safeGit(args, { cwd, signal, timeoutMs: 30_000 }).catch(() => undefined);
    // Without a commit yet, `status` still tells the trees apart.
    if (!result || (result.code !== 0 && args[0] === "status")) return undefined;
    hash.update(`${result.code}\0${result.stdout}\0`);
  }
  return hash.digest("hex");
}

interface BranchEntry {
  type: string;
  message?: { role?: string; content?: unknown; toolName?: string; isError?: boolean };
}

/** The last assistant text and the recent tool results, newest first. */
export function sessionEvidence(branch: readonly BranchEntry[]): { assistant: string; toolResults: string[] } {
  let assistant = "";
  const toolResults: string[] = [];
  for (let i = branch.length - 1; i >= 0 && toolResults.length < MAX_TOOL_RESULTS; i--) {
    const message = branch[i]?.type === "message" ? branch[i]?.message : undefined;
    if (message?.role === "assistant") assistant ||= messageText(message.content);
    if (message?.role === "toolResult")
      toolResults.push(
        `${message.toolName ?? "tool"}${message.isError ? " (failed)" : ""}:\n${messageText(message.content)}`,
      );
  }
  return { assistant, toolResults };
}
