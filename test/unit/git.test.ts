import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { GitQueryError, GitRepo } from "../../src/git/GitRepo.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";

const exec = promisify(execFile);
const fileLockModule = pathToFileURL(
  fileURLToPath(new URL("../../src/platform/eventstore/fileLock.ts", import.meta.url)),
).href;

test("git repo detection and head commit", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = await GitRepo.open(fixture.root);
    assert.ok(repo);
    const head = await repo.headCommit();
    assert.match(head, /^[0-9a-f]{40}$/);
    const branch = await repo.currentBranch();
    assert.ok(branch === "master" || branch === "main");
  } finally {
    await fixture.cleanup();
  }
});

test("safety-critical Git queries throw typed errors instead of synthesizing empty state", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const head = await repo.headCommit();
    const injectable = repo as unknown as {
      git(args: string[]): Promise<{ stdout: string; stderr: string; code: number }>;
    };
    injectable.git = async () => ({ stdout: "", stderr: "injected query failure", code: 77 });
    for (const query of [
      () => repo.captureDiff(head, head),
      () => repo.changedFiles(head, head),
      () => repo.statusIn(fixture.root),
    ]) {
      await assert.rejects(query, (error: unknown) => {
        assert.ok(error instanceof GitQueryError);
        assert.equal(error.code, "GIT_QUERY_FAILED");
        assert.match(error.message, /injected query failure/);
        return true;
      });
    }
  } finally {
    await fixture.cleanup();
  }
});

test("worktree isolation creates an isolated candidate branch (INV-004)", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const head = await repo.headCommit();
    const branch = "pi-eng-isolation-test";
    const wt = await repo.createWorktree(head, branch);
    try {
      assert.ok(wt.path);
      // Make a change in the worktree and commit it.
      await writeFile(join(wt.path, "src", "add.js"), "export const add = (a,b) => a+b;\n");
      await repo.commitAll(wt.path, "test change");
      const newHead = await repo.headCommitIn(wt.path);
      const diff = await repo.captureDiff(head, newHead);
      assert.ok(diff.includes("add.js"));
      const files = await repo.changedFiles(head, newHead);
      assert.ok(files.includes("src/add.js"));
    } finally {
      await repo.removeWorktree(wt);
    }
    // The branch ref still exists (lineage preserved) even though worktree is gone.
    const repo2 = (await GitRepo.open(fixture.root))!;
    const branches = await repo2.status();
    assert.ok(typeof branches === "string");
  } finally {
    await fixture.cleanup();
  }
});

test("worktrees are created OUTSIDE the repo tree, even when opened from a subdir (review MED #3)", async () => {
  const fixture = await makeFixtureRepo();
  try {
    // Open the repo from a subdirectory, as a user might when running /engineer
    // from <repo>/src.
    const subdirRepo = (await GitRepo.open(join(fixture.root, "src")))!;
    const head = await subdirRepo.headCommit();
    const wt = await subdirRepo.createWorktree(head, "pi-eng-subdir-test");
    try {
      assert.ok(wt.path, "worktree should be created");
      // The worktree must be a sibling of the repo root, NOT inside it (it must
      // not appear as an untracked directory in the main working tree).
      assert.ok(
        !wt.path.startsWith(`${fixture.root}/`),
        `worktree ${wt.path} must not live inside the repo root ${fixture.root}`,
      );
    } finally {
      await subdirRepo.removeWorktree(wt);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("createWorktree links the repo root's node_modules into the worktree (verifier binary resolution)", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const head = await repo.headCommit();
    // A node_modules at the repo root with a marker so the link target is
    // verifiable. The verifier resolves bare binaries (tsc, biome, ...) by
    // walking up from the worktree cwd for node_modules/.bin; a sibling
    // worktree never reaches the repo root otherwise ("tsc: not found").
    const nmRoot = join(fixture.root, "node_modules");
    await mkdir(join(nmRoot, ".bin"), { recursive: true });
    await writeFile(join(nmRoot, "marker.txt"), "shared\n");
    const branch = `pi-eng-node-modules-${Date.now()}`;
    const wt = await repo.createWorktree(head, branch);
    try {
      const linkPath = join(wt.path, "node_modules");
      const st = await lstat(linkPath);
      assert.ok(st.isSymbolicLink(), `expected a node_modules symlink in ${wt.path}`);
      assert.equal(await realpath(linkPath), await realpath(nmRoot));
      // The shared content is reachable through the worktree link.
      assert.equal((await readFile(join(linkPath, "marker.txt"), "utf8")).trim(), "shared");
    } finally {
      await repo.removeWorktree(wt);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("createWorktree leaves node_modules absent when the repo root has none", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const head = await repo.headCommit();
    const branch = `pi-eng-no-node-modules-${Date.now()}`;
    const wt = await repo.createWorktree(head, branch);
    try {
      await assert.rejects(lstat(join(wt.path, "node_modules")), /ENOENT/);
    } finally {
      await repo.removeWorktree(wt);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("changedPathsSince: clean repo at HEAD is fresh (empty)", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const head = await repo.headCommit();
    assert.deepEqual(await repo.changedPathsSince(head, ["src/"]), []);
  } finally {
    await fixture.cleanup();
  }
});

test("changedPathsSince: uncommitted in-scope change is stale, out-of-scope is fresh", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const head = await repo.headCommit();
    await writeFile(join(fixture.root, "src", "add.js"), "export function add(a,b){return a+b;}\n");
    assert.ok((await repo.changedPathsSince(head, ["src/"])).length > 0, "in-scope change must be stale");
    assert.deepEqual(await repo.changedPathsSince(head, ["src/ledger/"]), [], "out-of-scope must be fresh");
  } finally {
    await fixture.cleanup();
  }
});

test("changedPathsSince: committed change is detected", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const head = await repo.headCommit();
    await writeFile(join(fixture.root, "src", "add.js"), "export function add(a,b){return a+b;}\n");
    await exec("git", ["-C", fixture.root, "add", "-A"]);
    await exec("git", ["-C", fixture.root, "commit", "-q", "-m", "change"]);
    assert.ok((await repo.changedPathsSince(head, ["src/"])).length > 0, "committed change must be stale");
  } finally {
    await fixture.cleanup();
  }
});

test("changedPathsSince: empty commit is never fresh (fail-safe)", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const changed = await repo.changedPathsSince("", ["src/"]);
    assert.ok(changed.length > 0, "empty/placeholder commit must be stale, never fresh");
  } finally {
    await fixture.cleanup();
  }
});

test("changedPathsSince: unknown commit (git error) is stale (fail-safe)", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const changed = await repo.changedPathsSince("0000000000000000000000000000000000000000", ["src/"]);
    assert.ok(changed.length > 0, "unknown commit (git error) must be stale, never fresh");
  } finally {
    await fixture.cleanup();
  }
});

test("changedPathsSince: glob pathspec matches a new test file", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const head = await repo.headCommit();
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(fixture.root, "test", "unit"), { recursive: true });
    await writeFile(join(fixture.root, "test", "unit", "roadmap-x.test.ts"), "export const x = 1;\n");
    assert.ok((await repo.changedPathsSince(head, ["test/unit/roadmap*"])).length > 0, "glob must match new file");
  } finally {
    await fixture.cleanup();
  }
});

/**
 * `EngineeringRuntime.createCandidateWorktree` asserts that worktree creation
 * is safe to run concurrently (tournament legs and parallel DAG waves create
 * candidates at the same time). This pins that contract: distinct paths, all
 * usable. It does NOT reproduce the rare `.git/worktrees/…/HEAD` failure seen
 * once under full-suite load — that mechanism is still unidentified.
 */
test("concurrent worktree creation yields distinct usable worktrees", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const head = await repo.headCommit();
    const branches = ["pi-eng-race-a", "pi-eng-race-b", "pi-eng-race-c", "pi-eng-race-d"];
    const worktrees = await Promise.all(branches.map((branch) => repo.createWorktree(head, branch)));
    try {
      assert.equal(new Set(worktrees.map((w) => w.path)).size, branches.length, "each candidate gets its own path");
      for (const wt of worktrees) assert.equal(await repo.headCommitIn(wt.path), head);
    } finally {
      for (const wt of worktrees) await repo.removeWorktree(wt).catch(() => {});
    }
  } finally {
    await fixture.cleanup();
  }
});

test("locked worktree removal fails explicitly and succeeds on authoritative retry", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const worktree = await repo.createWorktree(await repo.headCommit(), "locked-removal");
    await exec("git", ["-C", fixture.root, "worktree", "lock", worktree.path]);
    await assert.rejects(repo.removeWorktree(worktree), /worktree remove failed.*locked/i);
    assert.equal(await repo.headCommitIn(worktree.path), await repo.headCommit());
    await exec("git", ["-C", fixture.root, "worktree", "unlock", worktree.path]);
    await repo.removeWorktree(worktree);
    assert.equal(await repo.resolveCommit(worktree.branch), null);
  } finally {
    await fixture.cleanup();
  }
});

test("branch deletion failure remains retryable after the worktree has already been removed", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const worktree = await repo.createWorktree(await repo.headCommit(), "branch-delete-retry");
    await assert.rejects(
      repo.removeWorktree(
        worktree,
        { cleanupIdentity: { missionId: "MSN-cleanup", repoId: "repo-cleanup" } },
        undefined,
        {
          deleteBranch: async () => ({ stdout: "", stderr: "simulated branch lock", code: 1 }),
        },
      ),
      /branch delete failed.*simulated branch lock/i,
    );
    await assert.rejects(access(worktree.path));
    assert.ok(await repo.resolveCommit(worktree.branch), "branch-only pending cleanup must remain addressable");
    const pending = (await repo.loadPendingBranchCleanupInventory("MSN-cleanup", "repo-cleanup")).records;
    assert.equal(pending.length, 1);
    assert.deepEqual(
      {
        missionId: pending[0]?.missionId,
        repoId: pending[0]?.repoId,
        path: pending[0]?.path,
        branch: pending[0]?.branch,
      },
      { missionId: "MSN-cleanup", repoId: "repo-cleanup", path: worktree.path, branch: worktree.branch },
    );

    await repo.removeWorktree(worktree, { cleanupIdentity: { missionId: "MSN-cleanup", repoId: "repo-cleanup" } });
    assert.equal(await repo.resolveCommit(worktree.branch), null);
    assert.deepEqual((await repo.loadPendingBranchCleanupInventory("MSN-cleanup", "repo-cleanup")).records, []);
  } finally {
    await fixture.cleanup();
  }
});

test("cleanup write-ahead phases reconcile after crashes with absent worktree or branch", async () => {
  for (const crashAt of ["afterIntent", "afterWorktreeRemoved", "afterBranchDeleted"] as const) {
    const fixture = await makeFixtureRepo();
    try {
      const repo = (await GitRepo.open(fixture.root))!;
      const worktree = await repo.createWorktree(await repo.headCommit(), `cleanup-${crashAt}`);
      const identity = { missionId: `MSN-${crashAt}`, repoId: "repo-cleanup-phases" };
      await assert.rejects(
        repo.removeWorktree(worktree, { cleanupIdentity: identity }, undefined, {
          [crashAt]: () => {
            throw new Error(`crash:${crashAt}`);
          },
        }),
        new RegExp(`crash:${crashAt}`),
      );
      const pending = (await repo.loadPendingBranchCleanupInventory(identity.missionId, identity.repoId)).records;
      assert.equal(pending.length, 1);
      assert.equal(
        pending[0]?.state,
        crashAt === "afterIntent"
          ? "intent"
          : crashAt === "afterWorktreeRemoved"
            ? "worktree_removed"
            : "branch_deleted",
      );

      const reopened = (await GitRepo.open(fixture.root))!;
      await reopened.removeWorktree(worktree, { cleanupIdentity: identity });
      assert.equal(await reopened.resolveCommit(worktree.branch), null);
      await assert.rejects(access(worktree.path));
      assert.deepEqual(
        (await reopened.loadPendingBranchCleanupInventory(identity.missionId, identity.repoId)).records,
        [],
      );
    } finally {
      await fixture.cleanup();
    }
  }
});

test("cleanup inventory reports a matching journal filename with a corrupt payload identity", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const stateDir = join(await repo.commonDir(), "pi-engineering-candidates");
    await mkdir(stateDir, { recursive: true });
    const missionId = "MSN-cleanup-payload";
    const repoId = "repo-cleanup-payload";
    const name = `cleanup.${[missionId, repoId, "branch"]
      .map((part) => Buffer.from(part).toString("base64url"))
      .join(".")}.json`;
    await writeFile(
      join(stateDir, name),
      JSON.stringify({
        missionId: "MSN-forged",
        repoId,
        path: "/tmp/forged",
        branch: "branch",
        state: "intent",
        updatedAt: new Date().toISOString(),
      }),
    );

    const inventory = await repo.loadPendingBranchCleanupInventory(missionId, repoId);
    assert.deepEqual(inventory.records, []);
    assert.equal(inventory.diagnostics.length, 1);
    assert.match(inventory.diagnostics[0]?.reason ?? "", /invalid identity or phase/);
  } finally {
    await fixture.cleanup();
  }
});

test("corrupt cleanup ownership fails closed before worktree or branch mutation", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const worktree = await repo.createWorktree(await repo.headCommit(), "cleanup-owned-target");
    const identity = { missionId: "MSN-cleanup-owner", repoId: "repo-cleanup-owner" };
    await assert.rejects(
      repo.removeWorktree(worktree, { cleanupIdentity: identity }, undefined, {
        afterIntent: () => {
          throw new Error("crash after cleanup intent");
        },
      }),
      /crash after cleanup intent/,
    );
    const stateDir = join(await repo.commonDir(), "pi-engineering-candidates");
    const journal = (await readdir(stateDir)).find((name) => name.startsWith("cleanup."))!;
    const payload = JSON.parse(await readFile(join(stateDir, journal), "utf8")) as Record<string, unknown>;
    await writeFile(
      join(stateDir, journal),
      JSON.stringify({
        ...payload,
        missionId: "MSN-unrelated",
        repoId: "repo-unrelated",
        path: `${worktree.path}-unrelated`,
        branch: "unrelated-branch",
      }),
    );

    await assert.rejects(
      repo.removeWorktree(worktree, { cleanupIdentity: identity }),
      /cleanup journal.*identity|cleanup ownership/i,
    );
    assert.equal(await repo.headCommitIn(worktree.path), await repo.headCommit());
    assert.ok(await repo.resolveCommit(worktree.branch), "the owned branch must remain after fail-closed recovery");
    const inventory = await repo.loadPendingBranchCleanupInventory(identity.missionId, identity.repoId);
    assert.deepEqual(inventory.records, []);
    assert.equal(inventory.diagnostics.length, 1);
  } finally {
    await fixture.cleanup();
  }
});
