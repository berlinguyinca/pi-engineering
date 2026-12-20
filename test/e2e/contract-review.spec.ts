import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "playwright/test";
test("review CLI correlates actual tool decision and refuses piped approval", () => {
  const cwd = test.info().outputPath("repo");
  mkdirSync(cwd, { recursive: true });
  const file = join(cwd, "contract.json");
  writeFileSync(
    file,
    JSON.stringify({
      taskId: "task",
      missionId: "m",
      objective: "docs",
      mode: "implementation",
      readRoots: [],
      writeRoots: [],
      allowedHosts: [],
      externalEffects: [],
      acceptanceCriteria: ["pass"],
      policyRevision: 1,
    }),
  );
  const script = resolve("scripts/contract-review.ts");
  const run = (...args: string[]) =>
    JSON.parse(execFileSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" }));
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import {TaskDiscipline} from "./src/taskDiscipline/hook.ts";import {disciplineFromEnv} from "./src/taskDiscipline/config.ts"; new TaskDiscipline(disciplineFromEnv({PI_TASK_DISCIPLINE:"enforce_all",PI_TASK_CONTRACT_FILE:process.argv[1]})).check({toolName:"write",toolCallId:"abc",cwd:process.cwd(),input:{path:"blocked.md"}})`,
    file,
  ]);
  const [d] = run("list", file, "m");
  expect(d.toolCallId).toBe("abc");
  const request = run("request", file, d.id, "needs docs");
  expect(request.policyRevision).toBe(2);
  const panel = JSON.parse(
    execFileSync(process.execPath, [script, "panel", file, "m"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, PI_TASK_DISCIPLINE: "enforce_all" },
    }),
  );
  expect(panel.recentDenials[0].id).toBe(d.id);
  expect(panel.recentReviews[0].deniedAction).toBe(d.id);
  const result = spawnSync(process.execPath, [script, "approve", file, request.id, request.digest], {
    cwd,
    input: "yes",
    encoding: "utf8",
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("operator terminal");
});
