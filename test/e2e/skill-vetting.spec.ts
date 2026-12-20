import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "playwright/test";
test("fresh isolated agent applies the draft to a new task before indexing", () => {
  test.setTimeout(240000);
  const cwd = test.info().outputPath("repo");
  mkdirSync(cwd, { recursive: true });
  const file = join(cwd, "SKILL.md");
  const suffix = crypto.randomUUID().slice(0, 6);
  const draft = `---\nname: code-guide\ndescription: Format issue IDs\n---\nWhen given an issue ID, append -${suffix} and reply with the result only.`;
  writeFileSync(file, draft);
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [resolve("scripts/skill-review.ts"), ...args], {
      cwd,
      encoding: "utf8",
      timeout: 110000,
    });
  const digest = JSON.parse(run("inspect", file)).digest;
  expect(() => run("test", file, "Format issue ID A12", "wrong", digest)).toThrow();
  expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
  expect(readFileSync(`${file}.results.jsonl`, "utf8")).toContain("failed");
  run("test", file, "Format issue ID B42", `B42-${suffix}`, digest);
  expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toContain("code-guide");
});
