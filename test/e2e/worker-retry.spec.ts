import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "playwright/test";
import { workerSessionGate } from "../../src/taskDiscipline/worker.ts";

test("retry loads the real worker extension from the same immutable policy", async () => {
  const base = test.info().outputPath("retry");
  const cwd = join(base, "repo");
  const agentDir = join(base, "agent");
  for (const path of [cwd, agentDir]) mkdirSync(path, { recursive: true });
  const file = join(base, "policy.json");
  writeFileSync(
    file,
    JSON.stringify({
      taskId: "test",
      objective: "review",
      mode: "review",
      policyRevision: 1,
      readRoots: [cwd],
      writeRoots: [],
      allowedHosts: [],
      externalEffects: [],
      acceptanceCriteria: ["pass"],
    }),
  );
  const env = {
    PI_TASK_DISCIPLINE: "enforce_all",
    PI_TASK_CONTRACT_FILE: file,
    PI_ENGINEERING_STATE_DIR: join(base, "state"),
  };
  const run = () => workerSessionGate({ taskId: "child", role: "review", cwd, mutating: false }, agentDir, env);
  const first = await run();
  const second = await run();
  expect(first?.extensions.extensions).toHaveLength(1);
  expect(second?.extensions.extensions).toHaveLength(1);
  expect(second?.file).toBe(first?.file);
});
