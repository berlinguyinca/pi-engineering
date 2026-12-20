import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatSkillsForPrompt, loadSkills } from "@earendil-works/pi-coding-agent";
import { claudeSkillPaths } from "../../src/skillpack/interactiveSkills.ts";

test("Claude roots are opt-in, prefer project, and preserve Pi and plugin skills", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pe-skill-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  const agentDir = join(root, "agent");
  const install = (dir: string, name: string, description: string) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nPRIVATE BODY`);
  };
  assert.deepEqual(claudeSkillPaths("both", cwd, root), []);
  install(join(cwd, ".claude/skills"), "review", "project review");
  install(join(root, ".claude/skills"), "review", "user review");
  install(join(root, ".claude/skills"), "deploy", "user deploy");
  install(join(cwd, ".pi/skills"), "deploy", "native deploy");
  install(join(root, "plugin"), "external", "plugin skill");
  assert.deepEqual(claudeSkillPaths(undefined, cwd, root), []);
  assert.deepEqual(claudeSkillPaths("user", cwd, root), [join(root, ".claude/skills")]);
  assert.deepEqual(claudeSkillPaths("project", cwd, root), [join(cwd, ".claude/skills")]);
  const { skills } = loadSkills({
    cwd,
    agentDir,
    includeDefaults: true,
    skillPaths: [join(root, "plugin"), ...claudeSkillPaths("both", cwd, root)],
  });
  const prompt = formatSkillsForPrompt(skills);
  for (const title of ["native deploy", "plugin skill", "project review"]) assert.ok(prompt.includes(title), prompt);
  assert.doesNotMatch(prompt, /PRIVATE BODY|user review|user deploy/);
});
