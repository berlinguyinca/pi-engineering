/**
 * Subagent tool registration glue (pi-engineering side).
 *
 * The vendored engine (./engine.ts, ./agents.ts) stays upstream-shaped; this
 * module supplies the repo-owned parts: built-in default agents mapped 1:1
 * from the spec §41 role prompts, and the shared gateway admission source.
 *
 * Registered through buildCoreTools/registerToolsTolerant in extensions/index.ts,
 * never as a separate pi.extensions entry (one runtime per session).
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { sharedAdmissionController } from "../../src/gateway/config.ts";
import { ROLE_PROMPTS } from "../../src/workers/prompts.ts";
import type { AgentConfig } from "./agents.ts";
import { type SubagentEngineDeps, createSubagentTool } from "./engine.ts";

/** Built-in agents mapped 1:1 from ROLE_PROMPTS (src/workers/prompts.ts). */
export function builtinSubagentAgents(): AgentConfig[] {
  const define = (name: string, description: string, systemPrompt: string, tools?: string[]): AgentConfig => ({
    name,
    description,
    tools,
    systemPrompt,
    source: "user",
    filePath: `<builtin:${name}>`,
  });
  return [
    define("scout", "Read-only investigation and recommendation", ROLE_PROMPTS.scout, [
      "read",
      "grep",
      "find",
      "ls",
      "bash",
    ]),
    define("planner", "Analyze the task and produce an implementation plan", ROLE_PROMPTS.planner, [
      "read",
      "grep",
      "find",
      "ls",
    ]),
    define("reviewer", "Independent review against the requirement and evidence", ROLE_PROMPTS.reviewer, [
      "read",
      "grep",
      "find",
      "ls",
      "bash",
    ]),
    define("worker", "Implement the assigned task", ROLE_PROMPTS.implementer),
  ];
}

/**
 * Build the subagent tool with production dependencies: shared gateway
 * admission (P3) and the pi event bus supplied by the caller (P4).
 */
export function buildSubagentTool(
  deps: {
    events?: SubagentEngineDeps["events"];
    /** P10: false for models the --no-extensions child cannot resolve. */
    modelAvailableToChild?: (model: string) => boolean;
  } = {},
): ToolDefinition {
  return createSubagentTool({
    events: deps.events,
    modelAvailableToChild: deps.modelAvailableToChild,
    admission: sharedAdmissionController(),
    builtinAgents: builtinSubagentAgents(),
  });
}
