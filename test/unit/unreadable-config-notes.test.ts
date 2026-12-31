/** A broken engineering.yaml may hold a secret on the broken line, so no reader may repeat the parser's message. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadContextThresholdConfig } from "../../src/context/thresholds.ts";
import { loadGithubSettings } from "../../src/github/settings.ts";
import { loadGoalConfig } from "../../src/goal/config.ts";
import { loadReviewOnlyModelConfig } from "../../src/guard/reviewOnlyModelGuard.ts";
import { loadAutoSpecConfig } from "../../src/integrations/autospec/provider.ts";
import { loadHindsightSettings, loadPolicy } from "../../src/lifecycle/policy.ts";
import { loadPlanReviewSettings } from "../../src/plan/planReviewConfig.ts";
import { loadQuotaFallbackConfig, loadValidatedQuotaFallbacks } from "../../src/runtime/quotaFallbackConfig.ts";
import { loadWorkerSkillPacksConfig } from "../../src/skillpack/workerPacks.ts";
import { loadVisionDelegateSettings } from "../../src/visionDelegation/config.ts";

type Layer = "global" | "repo";
interface Dirs {
  agentDir: string;
  cwd: string;
}

const READERS: Array<{ name: string; layers: Layer[]; load: (d: Dirs) => unknown }> = [
  { name: "context thresholds", layers: ["global"], load: (d) => loadContextThresholdConfig(d.agentDir) },
  { name: "github", layers: ["global"], load: (d) => loadGithubSettings(d.agentDir) },
  { name: "goal", layers: ["global"], load: (d) => loadGoalConfig(d.agentDir) },
  { name: "review-only models", layers: ["global"], load: (d) => loadReviewOnlyModelConfig(d.agentDir, {}) },
  { name: "quota fallbacks", layers: ["global"], load: (d) => loadQuotaFallbackConfig(d.agentDir) },
  { name: "validated quota fallbacks", layers: ["global"], load: (d) => loadValidatedQuotaFallbacks(d.agentDir) },
  { name: "vision delegation", layers: ["global"], load: (d) => loadVisionDelegateSettings(d.agentDir) },
  { name: "worker skill packs", layers: ["global"], load: (d) => loadWorkerSkillPacksConfig(d.cwd, d.agentDir) },
  { name: "policy", layers: ["global", "repo"], load: (d) => loadPolicy({ ...d, env: {} }) },
  { name: "memory", layers: ["global", "repo"], load: (d) => loadHindsightSettings(d.cwd, d.agentDir) },
  { name: "autospec", layers: ["global", "repo"], load: (d) => loadAutoSpecConfig(d.cwd, { ...d, env: {} }) },
  {
    name: "plan review",
    layers: ["global", "repo"],
    load: (d) => loadPlanReviewSettings(d.cwd, { agentDir: d.agentDir, env: {}, stateDir: d.agentDir }),
  },
];

const BROKEN = [
  { line: "token: a: hunter2", reason: "BLOCK_AS_IMPLICIT_KEY at line 1, column 8" },
  { line: "token: *hunter2", reason: "invalid YAML" }, // this error names the value itself and has no code
];

describe("a broken engineering.yaml is reported without its content", () => {
  for (const { name, layers, load } of READERS) {
    for (const layer of layers) {
      it(`${name}, ${layer} file`, async () => {
        const root = mkdtempSync(join(tmpdir(), "unreadable-config-"));
        const dirs: Dirs = { agentDir: join(root, "agent"), cwd: join(root, "repo") };
        const files = {
          global: join(dirs.agentDir, "engineering.yaml"),
          repo: join(dirs.cwd, ".pi", "engineering.yaml"),
        };
        try {
          mkdirSync(dirs.agentDir);
          mkdirSync(join(dirs.cwd, ".pi"), { recursive: true });
          // Plan review reports a broken repository file only when the global file turns it on.
          writeFileSync(files.global, "plan_review:\n  enabled: true\n");
          for (const { line, reason } of BROKEN) {
            writeFileSync(files[layer], `${line}\n`);
            const result = JSON.stringify(await load(dirs));
            assert.ok(result.includes(reason), `${reason} missing from ${result}`);
            assert.ok(!result.includes("hunter2"), `file content in ${result}`);
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  }
});
