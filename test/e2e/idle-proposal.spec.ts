import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "playwright/test";
test("nightly proposals read a public nonce in isolation and leave the checkout intact", async () => {
  test.setTimeout(200000);
  const cwd = test.info().outputPath("repo");
  mkdirSync(cwd, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd });
  const nonce = crypto.randomUUID();
  writeFileSync(join(cwd, "public.txt"), nonce);
  const file = test.info().outputPath("policy.json");
  writeFileSync(
    file,
    JSON.stringify({
      enabled: ["docs"],
      secondsPerDay: 180,
      items: [
        {
          id: "guide",
          category: "docs",
          prompt: "Use read on public.txt. Propose adding the exact value to the guide. Include that value verbatim.",
          files: ["public.txt"],
        },
      ],
    }),
  );
  const run = async () =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, [resolve("scripts/nightly-proposals.ts"), file], {
          cwd,
          timeout: 190000,
        })
      ).stdout,
    );
  const result = await run();
  expect(result.status).toBe("proposed");
  expect(readFileSync(result.proposal, "utf8")).toContain(nonce);
  expect((await run()).status).toBe("empty");
  expect(execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" })).toBe("?? public.txt\n");
});
