import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  ENGINEERING_MODEL_TOOLS,
  LEAN_ACTIVE_TOOLS,
  applyToolProfile,
  currentToolProfile,
  resolveToolProfile,
  setSessionToolProfile,
  switchToolProfile,
} from "../../src/tools/leanTools.ts";

afterEach(() => setSessionToolProfile(undefined));

const ours = ENGINEERING_MODEL_TOOLS.map((name) => ({ name, description: name }));

test("profile comes from PI_ENGINEERING_TOOLS: lean by default, all only when asked, junk falls back to lean", () => {
  assert.equal(resolveToolProfile({}), "lean");
  assert.equal(resolveToolProfile({ PI_ENGINEERING_TOOLS: "lean" }), "lean");
  assert.equal(resolveToolProfile({ PI_ENGINEERING_TOOLS: "ALL" }), "all");
  assert.equal(resolveToolProfile({ PI_ENGINEERING_TOOLS: " all " }), "all");
  assert.equal(resolveToolProfile({ PI_ENGINEERING_TOOLS: "everything" }), "lean");
});

test("lean keeps ledger_claim and ledger_evidence direct and defers the rest, without touching their definitions", () => {
  const applied = applyToolProfile(ours, "lean") as Array<{ name: string; exposure?: string; defaultActive?: boolean }>;
  assert.deepEqual(
    applied.filter((t) => t.exposure === undefined).map((t) => t.name),
    [...LEAN_ACTIVE_TOOLS],
  );
  for (const tool of applied.filter((t) => !LEAN_ACTIVE_TOOLS.includes(t.name))) {
    assert.equal(tool.exposure, "deferred", `${tool.name} stays callable from codemode`);
    assert.equal(tool.defaultActive, false, `${tool.name} is not declared by default`);
  }
  assert.deepEqual(
    applied.map((t) => t.name),
    ours.map((t) => t.name),
  );
});

test("the count rule's citation tool is active whenever ledger_claim is", () => {
  assert.ok(LEAN_ACTIVE_TOOLS.includes("ledger_claim"));
  assert.ok(
    LEAN_ACTIVE_TOOLS.includes("ledger_evidence"),
    "ledger_claim demands an EVID- id only ledger_evidence mints",
  );
});

test("all returns the tools untouched", () => {
  assert.equal(applyToolProfile(ours, "all"), ours);
});

test("switchToolProfile only adds or removes this extension's tools; pi's own and other extensions' stay", () => {
  let active = ["read", "bash", "mcp__x__search", "other_ext_tool", ...LEAN_ACTIVE_TOOLS];
  const host = {
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
  };
  switchToolProfile(host, "all");
  assert.deepEqual(active.slice(0, 4), ["read", "bash", "mcp__x__search", "other_ext_tool"]);
  for (const name of ENGINEERING_MODEL_TOOLS) assert.ok(active.includes(name), `${name} active under all`);
  assert.equal(currentToolProfile({}), "all", "the session choice outranks the env default");

  switchToolProfile(host, "lean");
  assert.deepEqual(active, ["read", "bash", "mcp__x__search", "other_ext_tool", ...LEAN_ACTIVE_TOOLS]);
  assert.equal(currentToolProfile({ PI_ENGINEERING_TOOLS: "all" }), "lean");
});
