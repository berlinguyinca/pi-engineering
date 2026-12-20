import { execFileSync } from "node:child_process";
import { expect, test } from "playwright/test";

test("published paired results support the recorded decision", () => {
  const report = execFileSync(process.execPath, ["scripts/handoff-vs-compaction.ts", "--report"], { encoding: "utf8" });
  expect(report.trim()).toEqual("handoff");
});
