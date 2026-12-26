import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";

/**
 * Files outside `src/orchestration/` that still depend on the mission engine.
 *
 * Missions are being removed (MISSION-REMOVAL-PLAN.md). This list may only get
 * shorter: do not add to it. Delete an entry once its file no longer imports the engine.
 */
const REMAINING_DEPENDANTS = [
  "extensions/index.ts",
  "scripts/dogfood-mission-recovery.ts",
  "scripts/dogfood-orchestration.ts",
  "scripts/dogfood-real-mission.ts",
  "scripts/pi-engineering.ts",
  "scripts/retirement-baseline-legacy.ts",
  "src/adapters/managedAutoSpec.ts",
  "src/bootstrap/pathPolicy.ts",
  "src/compaction/summaryInstructions.ts",
  "src/execution/delegation.ts",
  "src/git/worktreeOrphans.ts",
  "src/github/syncCli.ts",
  "src/index.ts",
  "src/integrations/autospec/dagIngest.ts",
  "src/integrations/autospec/planBinding.ts",
  "src/integrations/autospec/planCli.ts",
  "src/merge/MergeQueue.ts",
  "src/plannerWorker/sessionHandoff.ts",
  "src/platform/ControlPlane.ts",
  "src/platform/index.ts",
  "src/runtime/EngineeringRuntime.ts",
  "src/runtime/continuityWiring.ts",
  "src/runtime/host/durableMissionLookup.ts",
  "src/runtime/host/handoffResume.ts",
  "src/runtime/host/missionHandover.ts",
  "src/runtime/isolation/leaseReconcile.ts",
  "src/runtime/janitor.ts",
  "src/runtime/maintenanceModel.ts",
  "src/runtime/modelRouting.ts",
  "src/runtime/operatorModelPin.ts",
  "src/status/presence.ts",
  "src/status/presenceSeed.ts",
  "src/tools/coreTools.ts",
  "src/tools/missionReport.ts",
  "src/work/legacyMissionAdapter.ts",
  "src/work/taskLineage.ts",
  "src/work/taskRefs.ts",
];

const ROOT = resolve(import.meta.dirname, "../..");
const ENGINE = join(ROOT, "src", "orchestration") + sep;

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|mjs|js)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !file.includes(`${sep}node_modules${sep}`));
}

/** Relative module specifiers in static imports, re-exports, `import()` calls and import types. */
function relativeSpecifiers(text: string): string[] {
  return [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.[^"']+)["']/g)].map((match) => match[1] as string);
}

test("no new code depends on the mission engine", () => {
  const dependants = ["src", "extensions", "scripts"]
    .flatMap(sources)
    .filter((file) => !file.startsWith(ENGINE))
    .filter((file) =>
      relativeSpecifiers(readFileSync(file, "utf8")).some((spec) => resolve(dirname(file), spec).startsWith(ENGINE)),
    )
    .map((file) => relative(ROOT, file).split(sep).join("/"))
    .sort();
  assert.deepEqual(dependants, [...REMAINING_DEPENDANTS].sort());
});

test("the scan sees every form of import", () => {
  const text = [
    'import { a } from "./a.ts";',
    'export * from "./b.ts";',
    'import "./c.ts";',
    'const d = await import("./d.ts");',
    'type E = import("./e.ts").E;',
    'import fs from "node:fs";',
  ].join("\n");
  assert.deepEqual(relativeSpecifiers(text), ["./a.ts", "./b.ts", "./c.ts", "./d.ts", "./e.ts"]);
});
