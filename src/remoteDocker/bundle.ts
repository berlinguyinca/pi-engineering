/**
 * Pack HEAD plus uncommitted work into a git bundle.
 *
 * A dirty working tree is captured as a commit built on a PRIVATE temporary
 * index (`GIT_INDEX_FILE`): tracked edits, deletions and untracked non-ignored
 * files are included, the repository's real index and the shared stash stack
 * are never touched. The commit hangs off a temporary ref that is removed again
 * once the bundle is written.
 */
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeGitOrThrow } from "../git/safeGit.ts";

export interface BundleResult {
  bundlePath: string;
  /** Ref name stored in the bundle. */
  ref: string;
  /** Commit the ref names (HEAD when clean, a snapshot commit when dirty). */
  commit: string;
  head: string;
  dirty: boolean;
}

async function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  try {
    // trust "operator": the user's own git config applies to their own repository (bundle/commit-tree identity is set explicitly).
    const { stdout } = await safeGitOrThrow(args, {
      cwd,
      trust: "operator",
      env,
      maxBuffer: 64 * 1024 * 1024,
      timeoutMs: 300_000,
    });
    return stdout.trim();
  } catch (err) {
    throw new Error(`git ${args.slice(0, 2).join(" ")} failed: ${(err as Error).message.trim()}`);
  }
}

export async function headCommit(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "--verify", "HEAD"]);
}

export async function repoRootOf(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "--show-toplevel"]);
}

export function bundleRefName(runId: string): string {
  return `refs/pe-remote-docker/${runId}`;
}

export async function createBundle(repoRoot: string, runId: string, outFile: string): Promise<BundleResult> {
  const head = await git(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  const ref = bundleRefName(runId);
  const dirty = (await git(repoRoot, ["status", "--porcelain", "--untracked-files=all"])) !== "";
  let commit = head;
  let scratch: string | undefined;
  try {
    if (dirty) {
      scratch = await mkdtemp(join(tmpdir(), "pe-rd-index-"));
      const index = join(scratch, "index");
      const gitDir = await git(repoRoot, ["rev-parse", "--absolute-git-dir"]);
      // Start from the real index when present so intent-to-add and skip-worktree state do not matter.
      await copyFile(join(gitDir, "index"), index).catch(() => undefined);
      const env = { GIT_INDEX_FILE: index };
      await git(repoRoot, ["add", "-A"], env);
      const tree = await git(repoRoot, ["write-tree"], env);
      commit = await git(
        repoRoot,
        ["commit-tree", tree, "-p", head, "-m", `pe-remote-docker snapshot of uncommitted changes (${runId})`],
        {
          ...env,
          GIT_AUTHOR_NAME: "pe-remote-docker",
          GIT_AUTHOR_EMAIL: "pe-remote-docker@localhost",
          GIT_COMMITTER_NAME: "pe-remote-docker",
          GIT_COMMITTER_EMAIL: "pe-remote-docker@localhost",
        },
      );
    }
    await git(repoRoot, ["update-ref", ref, commit]);
    await git(repoRoot, ["bundle", "create", outFile, ref]);
  } finally {
    await git(repoRoot, ["update-ref", "-d", ref]).catch(() => undefined);
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
  return { bundlePath: outFile, ref, commit, head, dirty };
}
