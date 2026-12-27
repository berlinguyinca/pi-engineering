import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { GitRepo } from "../../src/git/GitRepo.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";

// Concurrent persists of the SAME record/target from the SAME process used to
// share one `<target>.<pid>.tmp` temp name. The first rename consumed the temp
// file and the second threw `ENOENT`, failing the whole integration step. Each
// persist call now uses a unique temp name (randomUUID), so concurrent calls for
// the same target must all succeed and leave a valid JSON journal on disk.

const updatedAt = new Date().toISOString();

interface PrivatePersists {
  persistPendingBranchCleanup(record: Record<string, unknown>, guard?: unknown): Promise<void>;
}

test("concurrent cleanup persists of the same record never ENOENT", async () => {
  const fixture = await makeFixtureRepo();
  try {
    const repo = (await GitRepo.open(fixture.root))!;
    const privateRepo = repo as unknown as PrivatePersists;
    const cleanup = {
      missionId: "MSN-1",
      repoId: "repo-1",
      path: join(fixture.root, "cand"),
      branch: "branch",
      state: "intent",
      updatedAt,
    };

    await Promise.all(Array.from({ length: 64 }, () => privateRepo.persistPendingBranchCleanup(cleanup)));

    const stateDir = join(await repo.commonDir(), "pi-engineering-candidates");
    const names = await readdir(stateDir);
    const journals = names.filter((n) => n.endsWith(".json"));
    assert.equal(journals.length, 1, "one cleanup journal must exist");
    for (const name of journals) {
      const parsed = JSON.parse(await readFile(join(stateDir, name), "utf8")) as Record<string, unknown>;
      assert.ok(parsed && typeof parsed === "object", "each journal must parse as JSON");
    }
  } finally {
    await fixture.cleanup();
  }
});
