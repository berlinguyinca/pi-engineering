import { readFileSync } from "node:fs";
import { dispatchBatch, observeBatch, processRunner } from "../src/work/ledgerBatch.ts";
const [action, batch, file, worker, ...args] = process.argv.slice(2);
if (!batch || !((action === "status" && !file) || (action === "start" && file && worker)))
  throw Error("Usage: ledger-batch.ts status ID | start ID tasks.json /absolute/worker [args...]");
const repo = process.cwd();
if (action === "start") {
  const controller = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => controller.abort());
  const handles = await dispatchBatch({
    signal: controller.signal,
    proof: process.env.PI_BATCH_PROOF ? JSON.parse(readFileSync(process.env.PI_BATCH_PROOF, "utf8")) : undefined,
    batch,
    repo,
    tasks: JSON.parse(readFileSync(file!, "utf8")),
    backend: processRunner(worker!, args),
  });
  const results = await Promise.all(handles.map((h) => h.done));
  if (results.some((r) => r.status !== "SUCCEEDED")) process.exitCode = 1;
}
console.log(JSON.stringify(await observeBatch(repo, batch)));
