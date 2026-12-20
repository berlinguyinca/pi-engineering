import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { checkTree, evaluateIntake, readPolicy } from "../src/intake/gate.ts";
try {
  const root = process.cwd();
  const config = readPolicy(root);
  const errors = checkTree(root, config);
  const file = process.argv[2];
  if (file) {
    const report = evaluateIntake(parse(readFileSync(file, "utf8")), config);
    console.error(JSON.stringify(report));
    errors.push(...report.failures);
  }
  if (errors.length) throw Error(errors.join("\n"));
  console.log("CLEAR");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.log("WAIT");
  process.exitCode = 1;
}
