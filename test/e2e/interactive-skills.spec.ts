import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "playwright/test";

test("Pi RPC exposes the selected Claude skill and respects --no-skills", async () => {
  const cwd = test.info().outputPath("project");
  const dir = join(cwd, ".claude", "skills", "example");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    "---\nname: example\ndescription: Review an example\n---\nPrivate skill instructions",
  );
  const list = (extra: string[]) =>
    execFileSync(
      resolve("node_modules/.bin/pi"),
      [
        "--no-extensions",
        "-e",
        resolve("src/skillpack/interactiveSkills.ts"),
        "--no-session",
        "--mode",
        "rpc",
        "--engineering-claude-skills",
        "project",
        ...extra,
      ],
      {
        cwd,
        env: { PATH: process.env.PATH, HOME: cwd, PI_CODING_AGENT_DIR: join(cwd, "agent") },
        encoding: "utf8",
        timeout: 15000,
        input: '{"type":"prompt","message":"/engineering-skills"}\n',
      },
    );
  const loaded = list([]);
  expect(loaded).toContain("/skill:example");
  expect(loaded).toContain("SKILL.md");
  expect(loaded).not.toContain("Private skill instructions");
  expect(list(["--no-skills"])).toContain("No matching skills loaded.");
});
