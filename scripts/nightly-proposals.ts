import { readFileSync } from "node:fs";
import { idleProposal, parseIdle } from "../src/work/idleProposal.ts";
const [policy] = process.argv.slice(2);
if (!policy) throw Error("Pass a trusted, operator-owned queue configuration");
const controller = new AbortController();
for (const name of ["SIGTERM", "SIGINT"] as const) process.once(name, () => controller.abort());
const result = await idleProposal(
  process.cwd(),
  parseIdle(JSON.parse(readFileSync(policy, "utf8"))),
  controller.signal,
);
console.log(JSON.stringify(result));
if (result.status === "failed") process.exitCode = 1;
