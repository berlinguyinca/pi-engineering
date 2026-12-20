import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("independent processes publish one complete read-only child policy", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-contract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "task.json");
  const child = {
    taskId: "retry",
    mode: "review",
    policyRevision: 1,
    objective: "review",
    readRoots: [],
    writeRoots: [],
    allowedHosts: [],
    externalEffects: [],
    acceptanceCriteria: ["pass"],
  };
  const program = `
    import { materializeWorkerContract } from "./src/taskDiscipline/worker.ts";
    import { parseContract } from "./src/taskDiscipline/contract.ts";
    materializeWorkerContract(parseContract(JSON.parse(process.argv[1])), process.argv[2]);
  `;
  await Promise.all(
    [1, 2].map(
      () =>
        new Promise<void>((resolve, reject) => {
          const proc = spawn(process.execPath, ["--input-type=module", "-e", program, JSON.stringify(child), file], {
            stdio: "inherit",
          });
          proc.once("error", reject);
          proc.once("exit", (code) => (code === 0 ? resolve() : reject(Error("publication failed"))));
        }),
    ),
  );
  assert.deepEqual(readdirSync(dir), ["task.json"]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).taskId, child.taskId);
  assert.equal(statSync(file).mode & 0o777, 0o400);
});
