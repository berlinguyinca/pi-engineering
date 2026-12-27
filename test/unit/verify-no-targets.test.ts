import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ArtifactStore } from "../../src/artifacts/ArtifactStore.ts";
import { type TournamentEntry, challengerMayDisplace, selectionCompare } from "../../src/runtime/EngineeringRuntime.ts";
import { CommandVerifier, NO_TARGETS_WARNING } from "../../src/verify/Verifier.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

/** A docs-only git repo: no package.json, Makefile, Cargo.toml or pytest config. */
async function docsRepo(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-notargets-repo-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "T");
  await writeFile(join(root, "README.md"), "# docs\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

describe("a repository with no verification targets", () => {
  it("Verifier passes with a non-blocking warning", async () => {
    const { root, cleanup } = await docsRepo();
    try {
      const verifier = new CommandVerifier();
      const store = await ArtifactStore.create(join(root, ".artifacts"));
      const outcome = await verifier.run(root, await verifier.detect(root), store);
      assert.equal(outcome.passed, true);
      assert.equal(outcome.noTargets, true);
      assert.equal(outcome.stages.length, 0);
      assert.equal(outcome.failedStage, null);
      assert.deepEqual(outcome.warnings, [NO_TARGETS_WARNING]);
    } finally {
      await cleanup();
    }
  });

  it("a Makefile without a test target still counts as no targets and passes", async () => {
    const { root, cleanup } = await docsRepo();
    try {
      await writeFile(join(root, "Makefile"), "docs:\n\t@echo docs\n");
      const verifier = new CommandVerifier();
      const store = await ArtifactStore.create(join(root, ".artifacts"));
      const outcome = await verifier.run(root, await verifier.detect(root), store);
      assert.equal(outcome.passed, true);
      assert.equal(outcome.noTargets, true);
    } finally {
      await cleanup();
    }
  });
});

describe("tournament selection with zero-evidence candidates", () => {
  const entry = (id: string, noTargets: boolean, files: number): TournamentEntry =>
    ({
      candidate: { id, changed_files: new Array(files).fill("f") },
      outcome: { passed: true, noTargets, stages: [], evidence: [], failedStage: null },
      findings: [],
      reviewCompleted: true,
      winner: false,
    }) as unknown as TournamentEntry;
  for (const strategy of ["stable", "changes", "findings"] as const) {
    it(`${strategy}: a candidate with real checks outranks a no-targets one`, () => {
      const zero = entry("A-first-and-smallest", true, 0);
      const real = entry("Z-last-and-largest", false, 9);
      const sorted = [zero, real].sort((a, b) => selectionCompare(a, b, strategy));
      assert.equal(sorted[0], real);
    });
  }

  it("a real-check lead is never displaced by a no-targets runner-up", () => {
    assert.equal(challengerMayDisplace(entry("A", false, 1), entry("B", true, 1)), false);
    assert.equal(challengerMayDisplace(entry("A", true, 1), entry("B", false, 1)), false);
    assert.equal(challengerMayDisplace(entry("A", false, 1), entry("B", false, 1)), true);
    assert.equal(challengerMayDisplace(entry("A", true, 1), entry("B", true, 1)), true);
  });
});
