import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { expect, test } from "playwright/test";
test("missing run exits with an alert without creating a ledger", () => {
  const file = test.info().outputPath("ledger.jsonl");
  const call = (action: string, ...args: string[]) =>
    spawnSync(process.execPath, ["scripts/nightly-watchdog.ts", action, file, ...args], { encoding: "utf8" });
  const check = call("check", "2025-02-01");
  expect(check.status).toBe(2);
  expect(JSON.parse(check.stdout).status).toBe("missing");
  expect(existsSync(file)).toBe(false);
  const first = call("observe", "first", "one");
  expect(first.status).toBe(0);
  expect(call("observe", "first", "one").stdout).toBe(first.stdout);
  expect(call("observe", "second", "two").status).toBe(0);
  const result = call("check");
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout).status).toBe("duplicate");
});
