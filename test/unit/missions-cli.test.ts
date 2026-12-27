import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runMissionsCommand } from "../../src/missions/cli.ts";
import { oldMission, writeOldMissions } from "../support/oldMissions.ts";

async function run(...args: string[]) {
  let out = "";
  let err = "";
  const code = await runMissionsCommand(args, {
    write: (text) => {
      out += text;
    },
    error: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-eng-missions-cli-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("pi-engineering missions", () => {
  it("lists the missions of a store, filtered, without changing it", async () => {
    await withDir(async (dir) => {
      await writeOldMissions(dir, (log) => {
        for (const [id, repoId] of [
          ["MSN-a", "repo-a"],
          ["MSN-b", "repo-b"],
          ["MSN-done", "repo-a"],
        ] as const) {
          oldMission(log, "/repo", `title ${id}`, { mission_id: id });
          log.event("workspace.authorized", {
            manifest: {
              manifestId: `WM-${id}`,
              missionId: id,
              generation: 1,
              authorizedRoots: [{ canonicalPath: "/repo", source: "launch_cwd", access: "write" }],
              repositories: [
                { repoId, canonicalRoot: "/repo", baseRef: "base", baseSha: "base", writableDomains: ["**"] },
              ],
              dependencyEdges: [],
              hash: `manifest-${id}`,
              createdAt: "2026-10-07T00:00:00.000Z",
            },
          });
        }
        log.status("MSN-done", "CANCELED");
      });
      const dirPath = join(dir, ".pi-eng");
      const file = join(dirPath, "orchestration.jsonl");
      const before = await readFile(file, "utf8");
      const ids = async (...args: string[]) =>
        (
          JSON.parse((await run("list", "--store", dirPath, "--json", ...args)).out) as Array<{ missionId: string }>
        ).map((row) => row.missionId);
      assert.deepEqual(await ids(), ["MSN-a", "MSN-b"]);
      assert.deepEqual(await ids("--all"), ["MSN-a", "MSN-b", "MSN-done"]);
      assert.deepEqual(await ids("--repo-id", "repo-a"), ["MSN-a"]);
      assert.deepEqual(await ids("--created-after", "2999-01-01T00:00:00Z"), []);
      assert.match((await run("list", "--store", file)).out, /MSN-a {2}NEW .*repo repo-a {2}title MSN-a/);
      assert.equal(await readFile(file, "utf8"), before, "listing writes nothing");
    });
  });

  it("has no cancel command", async () => {
    await withDir(async (dir) => {
      await writeOldMissions(dir, (log) => oldMission(log, dir, "still open", { mission_id: "MSN-a" }));
      const file = join(dir, ".pi-eng", "orchestration.jsonl");
      const before = await readFile(file, "utf8");
      const result = await run("cancel", "--store", file, "--mission", "MSN-a", "--yes");
      assert.equal(result.code, 2);
      assert.match(result.err, /unknown subcommand/);
      assert.equal(await readFile(file, "utf8"), before);
    });
  });

  it("rejects a store path without an orchestration store instead of creating an empty one", async () => {
    await withDir(async (dir) => {
      const result = await run("list", "--store", dir);
      assert.equal(result.code, 2);
      assert.match(result.err, /orchestration\.jsonl/);
      assert.deepEqual(await readdir(dir), [], "nothing was created in the mistyped directory");
    });
  });
});
