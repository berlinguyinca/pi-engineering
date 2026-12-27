import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "../..");
/** Built from parts, so that this file does not match itself. */
const ENGINE = ["orchest", "ration"].join("");

function imports(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|mjs|js)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !file.includes(`${sep}node_modules${sep}`))
    .filter((file) => new RegExp(`["'][./]+[^"']*/${ENGINE}/[^"']+\\.ts["']`).test(readFileSync(file, "utf8")))
    .map((file) => relative(ROOT, file));
}

/** Missions are gone (MISSION-REMOVAL-PLAN.md); `src/missions/` only reads the ones earlier versions ran. */
test("the mission engine is gone and nothing imports it", () => {
  assert.equal(existsSync(join(ROOT, "src", ENGINE)), false);
  assert.deepEqual(["src", "extensions", "scripts", "test"].flatMap(imports), []);
});
