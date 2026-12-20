import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "playwright/test";
test("live gateway probe is independent of mission state", () => {
  const provider = JSON.parse(readFileSync(join(homedir(), ".pi/agent/models.json"), "utf8")).providers.metabolomics;
  const output = test.info().outputPath("no-mission.json");
  const probe = execFileSync(process.execPath, ["scripts/dogfood-real-mission.ts", "--probe-only", "--out", output], {
    encoding: "utf8",
    env: {
      ...process.env,
      PI_DOGFOOD_GATEWAY_API_KEY: provider.apiKey,
      PI_DOGFOOD_GATEWAY_BASE_URL: provider.baseUrl,
      PI_DOGFOOD_MODEL: "metabolomics/qwen4",
    },
  });
  expect(JSON.parse(probe)).toMatchObject({ ready: true, status: 200, chatRequests: 1 });
  expect(existsSync(output)).toBe(false);
});
