import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "playwright/test";
test("standalone intake names unresolved branches and applies repo decisions", async () => {
  const cwd = test.info().outputPath("repo");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(
    join(cwd, "spec.yaml"),
    "minutes: 121\ngoals: fast\nacceptance: run tests\nboundaries: loader only\nalternatives: caching\n",
  );
  const run = () =>
    spawnSync(process.execPath, [resolve("scripts/engineering-gate.ts"), "spec.yaml"], { cwd, encoding: "utf8" });
  const blocked = run();
  expect(blocked.stdout).toBe("WAIT\n");
  expect(blocked.status).toBe(1);
  expect(blocked.stderr).toContain("assumptions");
  writeFileSync(join(cwd, ".pi/architecture.yaml"), "minutes: 150\npositions: {assumptions: Linux}\n");
  const clear = run();
  expect(clear.status).toBe(0);
  expect(clear.stdout).toBe("CLEAR\n");
  expect(clear.stderr).toContain("architecture.yaml#positions.assumptions");
});
