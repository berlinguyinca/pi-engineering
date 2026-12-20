import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "playwright/test";
test("fresh judge sees real acceptance evidence and a later edit invalidates completion", () => {
  test.setTimeout(150000);
  const cwd = test.info().outputPath("repo");
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q");
  writeFileSync(join(cwd, "echo.cjs"), "process.stdin.pipe(process.stdout)");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "initial");
  const policy = test.info().outputPath("proof.json");
  writeFileSync(
    policy,
    JSON.stringify({
      checks: [
        {
          id: "echo",
          does: "Preserve the exact two specified input strings",
          done: "Echo one and two verbatim",
          wrong: "Either output changes",
          command: [process.execPath, "echo.cjs"],
          inputs: ["one", "two"],
        },
      ],
    }),
  );
  const file = test.info().outputPath("tasks.json");
  writeFileSync(
    file,
    JSON.stringify([
      {
        id: "test",
        owner: "builder",
        task: "Verify existing echo.cjs preserves the two exact stdin strings one and two. No changes required.",
      },
    ]),
  );
  const run = (script: string, ...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [resolve(script), ...args], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, PI_BATCH_PROOF: policy },
      }),
    );
  const script = "scripts/ledger-batch.ts";
  const [task] = run(script, "start", "proof", file, process.execPath, "-e", "process.exit(0)");
  expect(task.status).toBe("awaiting-proof");
  const result = run("scripts/batch-proof.ts", "proof", "test", policy);
  expect(result.decision.text).toMatch(/^PASS/);
  expect(run(script, "status", "proof")[0].status).toBe("done");
  writeFileSync(join(task.worktree, "echo.cjs"), "");
  expect(run(script, "status", "proof")[0].status).toBe("awaiting-proof");
});
