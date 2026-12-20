import { execFileSync } from "node:child_process";
import { expect, test } from "playwright/test";
test("recalculate published token totals offline", () => {
  const rows = JSON.parse(
    execFileSync(process.execPath, ["scripts/token-economy.ts", "--report"], { encoding: "utf8" }),
  );
  expect(rows).toHaveLength(6);
  expect(rows[0].tokens).toBe(7348);
  expect(rows[5].tokens).toBe(2135);
  expect(rows[5].passed).toEqual([true, true, true]);
});
