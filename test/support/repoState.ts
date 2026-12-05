import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const spawn = promisify(execFile);

/** How this module reaches git; a test can substitute a model of git's index locking. */
export type RunGit = (args: readonly string[]) => Promise<{ stdout: string }>;

const runGit: RunGit = (args) => spawn("git", [...args], { maxBuffer: 64 * 1024 * 1024 });

/**
 * A content fingerprint of a repository: HEAD, the staged tree, porcelain status, and the SHA-256 of
 * every working-tree file (tracked or untracked-and-not-ignored).
 *
 * The commands run ONE AT A TIME, and the pure read carries git's `--no-optional-locks`. That ordering
 * is the whole point; do not "optimise" it back into a `Promise.all`.
 *
 * It used to fan all five over one repository concurrently, and that races against git itself:
 * `status` (and `diff` against the worktree) refreshes the index and takes `.git/index.lock` to write
 * the refreshed copy back, while `write-tree` and `ls-files` need that same index and FAIL HARD when
 * the lock belongs to somebody else. No second process is required — the batch is its own competitor.
 * Measured on a fresh fixture whose files are stat-dirty (mtime touched, content unchanged), 40 trials:
 * 1 `index.lock` failure with the concurrent form, 0 with this one. In the suite the same helper is
 * called twice per test, which is what turned it into the ~1-in-3 failure of
 * `mission-reliability-foundation.test.ts` on Node 26 (`fatal: Unable to create '…/.git/index.lock':
 * File exists.` from `git write-tree`).
 *
 * Serialising removes the self-race; `--no-optional-locks` on `status` additionally keeps this reader
 * from becoming the lock holder for whatever else is working in the repository (a candidate worktree
 * operation, an integration run), because a reader that cannot take the lock simply reads.
 */
export async function repositoryState(
  root: string,
  git: RunGit = runGit,
): Promise<{
  head: string;
  indexTree: string;
  status: string;
  worktree: Record<string, string>;
}> {
  const head = await git(["-C", root, "rev-parse", "HEAD"]);
  const status = await git(["-C", root, "--no-optional-locks", "status", "--porcelain=v2", "-z"]);
  const tracked = await git(["-C", root, "ls-files", "-z"]);
  const untracked = await git(["-C", root, "ls-files", "--others", "--exclude-standard", "-z"]);
  const indexTree = await git(["-C", root, "write-tree"]);

  const files = [...new Set([...tracked.stdout.split("\0"), ...untracked.stdout.split("\0")].filter(Boolean))].sort();
  const worktree: Record<string, string> = {};
  for (const path of files) {
    worktree[path] = createHash("sha256")
      .update(await readFile(join(root, path)))
      .digest("hex");
  }
  return { head: head.stdout.trim(), indexTree: indexTree.stdout.trim(), status: status.stdout, worktree };
}
