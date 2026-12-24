/**
 * The declaration of every active tool (name, description, JSON schema) is resent on every
 * request. These ceilings keep the default set from growing back; raise one only with a
 * measurement showing the model needs the words. Chars/token is the ratio measured on real
 * sessions (3.9).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSubagentTool } from "../../extensions/subagent/tool.ts";
import { buildVerifyTools } from "../../src/delivery/tools.ts";
import { buildCoreTools } from "../../src/tools/coreTools.ts";
import { LEAN_ACTIVE_TOOLS } from "../../src/tools/leanTools.ts";

const CHARS_PER_TOKEN = 3.9;
const tools = [...buildCoreTools(() => null), buildSubagentTool({}), ...buildVerifyTools()];
const declared = (t: { name: string; description: string; parameters: unknown }): number =>
  JSON.stringify({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })
    .length;

const PER_TOOL_CHARS: Record<string, number> = {
  ledger_claim: 800,
  ledger_evidence: 850,
  ledger_read: 400,
  artifact_read: 360,
  repo_search: 260,
  symbol: 380,
  tests_for: 300,
  subagent: 1200,
  verify_web: 800,
  verify_deploy: 850,
  verify_stubs: 520,
  verify_ci: 450,
};

test("every tool is covered by a budget", () => {
  assert.deepEqual(tools.map((t) => t.name).sort(), Object.keys(PER_TOOL_CHARS).sort());
});

for (const tool of tools) {
  test(`${tool.name} declaration stays within ${PER_TOOL_CHARS[tool.name]} chars`, () => {
    assert.ok(declared(tool) <= PER_TOOL_CHARS[tool.name]!, `${tool.name} is ${declared(tool)} chars`);
  });
}

test("the default active set costs at most 400 tokens per request", () => {
  const chars = tools.filter((t) => LEAN_ACTIVE_TOOLS.includes(t.name)).reduce((n, t) => n + declared(t), 0);
  assert.ok(chars / CHARS_PER_TOKEN <= 400, `${(chars / CHARS_PER_TOKEN).toFixed(0)} tokens`);
});

test("no description repeats codemode call syntax (pi adds that itself)", () => {
  for (const tool of tools) assert.doesNotMatch(tool.description, /Codemode|tools\.\w+\(/i, tool.name);
});
