/** Run records live under the pi-engineering machine-local state root: `<root>/remote-docker/<runId>/run.json`. */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveStateRoot } from "../runtime/isolation/stateDir.ts";

export interface RunRecord {
  runId: string;
  cluster: string;
  ssh: string;
  remoteDir: string;
  commit: string;
  dirty: boolean;
  submittedAt: string;
  jobId?: string;
  sbatch?: string;
}

export function newRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `rd-${stamp}-${randomBytes(2).toString("hex")}`;
}

export const RUN_ID_RE = /^rd-\d{14}-[0-9a-f]{4}$/;

export function runDir(runId: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!RUN_ID_RE.test(runId))
    throw new Error(`invalid run id ${JSON.stringify(runId)} (expected rd-YYYYMMDDHHMMSS-xxxx)`);
  return join(resolveStateRoot(env), "remote-docker", runId);
}

export async function saveRun(rec: RunRecord, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const dir = runDir(rec.runId, env);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "run.json"), `${JSON.stringify(rec, null, 2)}\n`);
}

export async function loadRun(runId: string, env: NodeJS.ProcessEnv = process.env): Promise<RunRecord> {
  try {
    return JSON.parse(await readFile(join(runDir(runId, env), "run.json"), "utf8")) as RunRecord;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(`unknown run id ${runId} (no record under ${runDir(runId, env)})`);
    throw err;
  }
}
