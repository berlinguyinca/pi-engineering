import { readFileSync } from "node:fs";
import { verifyBatch } from "../src/work/batchProof.ts";
const [batch, id, file] = process.argv.slice(2);
if (!batch || !id || !file) throw Error("Usage: batch-proof.ts BATCH TASK TRUSTED_POLICY");
const result = await verifyBatch(process.cwd(), batch, id, JSON.parse(readFileSync(file, "utf8")));
console.log(JSON.stringify(result));
if (result.status !== "passed") process.exitCode = 1;
