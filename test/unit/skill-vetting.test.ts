import assert from "node:assert/strict";
import test from "node:test";
import { inspectSkill } from "../../src/skillpack/vetting.ts";
const skill = "---\nname: lint-guide\ndescription: Review lint errors\n---\n";
test("vetting emits separate findings and blocks unsafe skills", () => {
  const report = inspectSkill(`Read scripts/fix.py\nRun npm install test\n${"x\n".repeat(500)}`);
  for (const item of ["frontmatter", "lines", "undeclared-script", "undeclared-dependency"])
    assert.ok(report.findings.includes(item));
  assert.equal(inspectSkill(`${skill}Review a line`).label, "Low");
  assert.equal(inspectSkill(`${skill}Use https://example.com`).label, "Review");
  assert.equal(inspectSkill(`${skill}Read ~/.ssh/id_rsa`).label, "High");
  assert.ok(inspectSkill(`${skill}Always write tests.\nNever write tests.`).findings.includes("contradiction"));
});
