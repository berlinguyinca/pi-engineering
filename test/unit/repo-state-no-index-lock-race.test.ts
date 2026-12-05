import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { type RunGit, repositoryState } from "../support/repoState.ts";

const sh = promisify(execFile);

/**
 * git's index locking, as a model, so the property under test is checkable without waiting for a race.
 *
 * Observed against real git (2.55.0), on a fixture whose tracked file is stat-dirty so a reader wants
 * to write the refreshed index back:
 *   - `status` / `diff` against the worktree refresh the index and take `.git/index.lock` to write it,
 *     and tolerate NOT getting it (that is what `--no-optional-locks` guarantees);
 *   - `write-tree` and `ls-files` need the index and fail hard while the lock belongs to someone else:
 *     `fatal: Unable to create '<gitdir>/.git/index.lock': File exists.`
 * The shipped helper used to issue all five in one `Promise.all`, so the first pair held the lock the
 * second pair needed. 1 failure in 40 trials of that shape, 0 with the shipped ordering.
 */
function lockingGit(opts: { lockAware: boolean }): {
  git: RunGit;
  peakIndexUsers: () => number;
  failures: () => string[];
} {
  let users = 0;
  let peak = 0;
  const failures: string[] = [];
  const git: RunGit = async (args) => {
    const sub = args.find((a) => !a.startsWith("-") && a !== "git" && !a.startsWith("/"));
    const refreshes = sub === "status" || sub === "diff";
    const needsIndex = sub === "write-tree" || sub === "ls-files";
    const tolerant = args.includes("--no-optional-locks");
    const output =
      sub === "status"
        ? "1 .N.... src/add.js\0"
        : sub === "diff"
          ? ""
          : sub === "write-tree"
            ? "8c1a4b0f3e2d1c0b5a697887766554433221100f\n"
            : sub === "ls-files"
              ? args.includes("--others")
                ? ""
                : "src/add.js\0"
              : "f00df00df00df00df00df00df00df00df00df00d\n";
    // A refreshing reader holds the lock unless it declared that it can live without it.
    if (refreshes && !(opts.lockAware && tolerant)) {
      users++;
      peak = Math.max(peak, users);
      await new Promise((r) => setTimeout(r, 2));
      users--;
      return { stdout: output };
    }
    if (needsIndex) {
      users++;
      peak = Math.max(peak, users);
      if (users > 1) {
        users--;
        const stderr = `fatal: Unable to create '/tmp/fixture/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository, or the lock file may be stale`;
        const error = new Error(`Command failed: git ${sub}\n${stderr}`) as Error & { stderr: string };
        error.stderr = stderr;
        failures.push(stderr);
        throw error;
      }
      await new Promise((r) => setTimeout(r, 2));
      users--;
    }
    return { stdout: output };
  };
  return { git, peakIndexUsers: () => peak, failures: () => failures };
}

describe("repository fingerprint does not compete with itself for the index lock", () => {
  it("never has two index users in flight, and reports the fingerprint", async () => {
    const root = await mkdtemp(join(tmpdir(), "repo-state-fp-"));
    try {
      await mkdir(join(root, "src"), { recursive: true });
      await writeFile(join(root, "src", "add.js"), "export function add(a, b) { return a + b;\n}\n");
      const model = lockingGit({ lockAware: true });
      const state = await repositoryState(root, model.git);

      assert.equal(model.peakIndexUsers(), 1, "two index commands overlapped: the fingerprint self-races");
      assert.deepEqual(model.failures(), []);
      assert.equal(state.head, "f00df00df00df00df00df00df00df00df00df00d");
      assert.equal(state.indexTree, "8c1a4b0f3e2d1c0b5a697887766554433221100f");
      assert.match(state.status, /src\/add\.js/);
      assert.equal(Object.keys(state.worktree).length, 1);
      assert.match(state.worktree["src/add.js"] ?? "", /^[0-9a-f]{64}$/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("would have failed with the concurrent shape it replaced", async () => {
    // Guards the model itself: if the same five commands run in one batch against a git that locks,
    // the batch fails. If this ever passes without a failure, the model stopped describing git.
    const model = lockingGit({ lockAware: false });
    const concurrent = () =>
      Promise.all([
        model.git(["-C", "/tmp/fixture", "rev-parse", "HEAD"]),
        model.git(["-C", "/tmp/fixture", "write-tree"]),
        model.git(["-C", "/tmp/fixture", "status", "--porcelain=v2", "-z"]),
        model.git(["-C", "/tmp/fixture", "ls-files", "-z"]),
        model.git(["-C", "/tmp/fixture", "ls-files", "--others", "--exclude-standard", "-z"]),
      ]);
    await assert.rejects(concurrent(), /index\.lock/);
  });

  it("against real git on a stat-dirty fixture, the fingerprint never trips the lock", async () => {
    // The shape of the real failure, end to end: init, commit, touch (content unchanged, so the index
    // is stale by mtime and every reader wants a refresh), then take the fingerprint.
    const root = await mkdtemp(join(tmpdir(), "repo-state-real-"));
    const attempts = Number(process.env.REPO_STATE_TRIALS ?? 25);
    let lockErrors = 0;
    try {
      for (let i = 0; i < attempts; i++) {
        await sh("git", ["-C", root, "init", "-q"]);
        await sh("git", ["-C", root, "config", "user.email", "probe@example.invalid"]);
        await sh("git", ["-C", root, "config", "user.name", "Probe"]);
        await mkdir(join(root, "src"), { recursive: true });
        await writeFile(join(root, "src", "add.js"), "export function add(a, b) { return a + b;\n}\n");
        await sh("git", ["-C", root, "add", "-A"]);
        await sh("git", ["-C", root, "commit", "-q", "-m", "base"]);
        const when = new Date();
        await utimes(join(root, "src", "add.js"), when, when);
        try {
          const state = await repositoryState(root);
          assert.equal(Object.keys(state.worktree).length, 1);
          assert.ok(state.indexTree.length >= 40);
        } catch (error) {
          const text = String((error as { stderr?: string }).stderr ?? error);
          if (!text.includes("index.lock")) throw error;
          lockErrors++;
        }
        await rm(join(root, ".git"), { recursive: true, force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    assert.equal(lockErrors, 0, `${lockErrors}/${attempts} fingerprints died on .git/index.lock`);
  });
});
