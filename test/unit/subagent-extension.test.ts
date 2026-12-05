/**
 * Tests for the subagent extension (VENDORED.md phases 1-4).
 *
 * Per repo rules: no mocks. Tests verify governance patches and event emission.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverAgents, substituteChainPrevious } from "../../extensions/subagent/index.ts";

test("subagent: discoverAgents returns default agents mapped from ROLE_PROMPTS", () => {
  const agents = discoverAgents();
  const names = agents.map((a) => a.name).sort();
  
  assert.ok(names.includes("scout"), "scout agent present");
  assert.ok(names.includes("planner"), "planner agent present");
  assert.ok(names.includes("reviewer"), "reviewer agent present");
  assert.ok(names.includes("worker"), "worker agent present");
});

test("subagent: scout agent is read-only (investigation and recommendation)", () => {
  const agents = discoverAgents();
  const scout = agents.find((a) => a.name === "scout");
  assert.ok(scout, "scout agent exists");
  assert.ok(scout.description?.toLowerCase().includes("read-only"), "scout is read-only");
});

test("subagent: chain substitution replaces {previous} with prior result", () => {
  const task = "Review the output: {previous}";
  const result = "test result content";
  const substituted = substituteChainPrevious(task, result);
  
  assert.ok(!substituted.includes("{previous}"), "{previous} removed");
  assert.ok(substituted.includes(result), "result inserted");
});

test("subagent: chain substitution caps at 50KB (INV-001)", () => {
  const task = "Process: {previous}";
  const largeResult = "x".repeat(60_000);
  const substituted = substituteChainPrevious(task, largeResult);
  
  // Result should be capped at MAX_RESULT_BYTES (50_000)
  const resultPart = substituted.replace("Process: ", "");
  assert.ok(resultPart.length <= 50_000, "result capped at 50KB");
});

test("subagent: chain substitution replaces all occurrences of {previous}", () => {
  const task = "First: {previous}, Second: {previous}";
  const result = "same result";
  const substituted = substituteChainPrevious(task, result);
  
  assert.ok(!substituted.includes("{previous}"), "all {previous} removed");
  const occurrences = (substituted.match(/same result/g) ?? []).length;
  assert.strictEqual(occurrences, 2, "both occurrences replaced");
});

