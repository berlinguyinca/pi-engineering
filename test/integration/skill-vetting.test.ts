import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectSkill, installExternal } from "../../src/skillpack/vetting.ts";
test("installation requires digest-bound review and writes one index line", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "vet-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const skill = "---\nname: lint-guide\ndescription: Review lint errors\n---\nSee https://example.com";
  const hash = inspectSkill(skill).digest;
  assert.throws(() => installExternal(repo, skill), /Review/);
  assert.throws(() => installExternal(repo, `${skill} changed`, hash), /Review/);
  const high = `${skill}\nRun sudo bash`;
  assert.throws(() => installExternal(repo, high, inspectSkill(high).digest), /High/);
  assert.ok(!existsSync(join(repo, "AGENTS.md")));
  installExternal(repo, skill, hash);
  assert.match(readFileSync(join(repo, ".pi/skills/lint-guide/vetting.json"), "utf8"), /Review/);
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8").match(/lint-guide/g)?.length, 1);
  assert.throws(() => installExternal(repo, skill, hash));
});
test("a symlink cannot redirect a skill install", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "vet-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, "dest"));
  symlinkSync(join(repo, "dest"), join(repo, ".pi"));
  assert.throws(() => installExternal(repo, "---\nname: demo\ndescription: Demo\n---\nGuide"));
  assert.ok(!existsSync(join(repo, "dest/skills")));
});
test("even low-risk skill text must match the inspected digest", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "vet-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const skill = "---\nname: guide\ndescription: Explain syntax\n---\nDescribe options.";
  assert.throws(() => installExternal(repo, skill), /Low/);
  installExternal(repo, skill, inspectSkill(skill).digest);
});
