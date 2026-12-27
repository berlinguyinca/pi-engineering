/** The tools of a worker read the worktree it runs in, not the checkout the session was started from. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";

const exec = promisify(execFile);

async function commit(cwd: string, file: string, text: string): Promise<void> {
  await writeFile(join(cwd, file), text);
  await exec("git", ["add", "."], { cwd });
  await exec("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", file], { cwd });
}

test("repo_search reads the worker's worktree, and the session's checkout everywhere else", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-eng-tools-worktree-")));
  const [root, worktree, other] = ["repo", "worktree", "other"].map((name) => join(dir, name)) as [
    string,
    string,
    string,
  ];
  try {
    for (const path of [root, other]) {
      await exec("git", ["init", "-q", path]);
      await commit(path, "base.txt", "base\n");
    }
    await exec("git", ["worktree", "add", "-q", "-b", "work", worktree], { cwd: root });
    await commit(root, "main.txt", "needleInCheckout\n");
    await commit(worktree, "change.txt", "needleInWorktree\n");
    await commit(other, "other.txt", "needleInOther\n");

    const runtime = await EngineeringRuntime.open({ cwd: root, worker: new FakeWorkerExecutor({}) });
    try {
      const tool = runtime.coreTools.find((candidate) => candidate.name === "repo_search")!;
      const search = async (cwd: string) =>
        JSON.stringify(
          (await tool.execute("call", { query: "needleIn" }, undefined, undefined, { cwd } as never)).content,
        );
      assert.match(await search(worktree), /change\.txt/);
      assert.doesNotMatch(await search(worktree), /main\.txt/);
      for (const cwd of [root, other, join(dir, "missing")]) {
        assert.match(await search(cwd), /main\.txt/, cwd);
        assert.doesNotMatch(await search(cwd), /other\.txt|change\.txt/, cwd);
      }
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
