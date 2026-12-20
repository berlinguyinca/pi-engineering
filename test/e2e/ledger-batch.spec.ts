import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "playwright/test";
test("coordinator interruption keeps the dispatch and private worktrees observable", async () => {
  const cwd = test.info().outputPath("repo");
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "initial");
  const tasks = ["first", "second", "third"].map((id) => ({ id, owner: id, task: id }));
  writeFileSync(join(cwd, "tasks.json"), JSON.stringify(tasks));
  const script = resolve("scripts/ledger-batch.ts");
  const processHandle = spawn(
    process.execPath,
    [
      script,
      "start",
      "run",
      "tasks.json",
      process.execPath,
      "-e",
      'require("node:fs").writeFileSync("ready","yes");setTimeout(()=>{},4000)',
    ],
    { cwd, stdio: "ignore" },
  );
  const exited = once(processHandle, "exit");
  try {
    await expect
      .poll(() => tasks.every((t) => existsSync(join(cwd, ".git/pi-batches/run/trees", t.id, "ready"))))
      .toBe(true);
  } finally {
    processHandle.kill("SIGTERM");
    await exited;
  }
  const status = () => JSON.parse(execFileSync(process.execPath, [script, "status", "run"], { cwd, encoding: "utf8" }));
  const rows = status();
  expect(rows).toHaveLength(3);
  for (const row of rows) {
    expect(row.status).toBe("blocked");
    expect(row.tree).toBe("dirty");
  }
  expect(status()).toEqual(rows);
});
