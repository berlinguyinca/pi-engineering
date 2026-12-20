import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "playwright/test";
test("scheduled memory CLI only proposes memory on a labelled session", () => {
  const cwd = test.info().outputPath("repo");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q");
  writeFileSync(join(cwd, ".pi/dream.json"), "{}");
  git("add", ".pi");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "initial");
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [resolve("scripts/project-dream.ts"), cwd, ...args], { cwd, encoding: "utf8" }),
    );
  expect(run().status).toBe("unchanged");
  writeFileSync(
    join(cwd, "session.jsonl"),
    [
      JSON.stringify({ type: "session", cwd }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", timestamp: 123, content: [{ type: "text", text: "Fact[ci]: woodpecker" }] },
      }),
    ].join("\n"),
  );
  expect(run().status).toBe("scheduled");
  const proposal = run("--now");
  expect(proposal.status).toBe("proposed");
  expect(git("-C", proposal.worktree, "diff", "--cached", "--name-only")).toBe("MEMORY.md\n");
  expect(run("--now").status).toBe("unchanged");
});
