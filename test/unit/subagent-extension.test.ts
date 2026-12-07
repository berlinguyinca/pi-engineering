/**
 * Tests for the vendored subagent engine (extensions/subagent/).
 *
 * Per repo rules: no mocks. The child `pi` process is replaced by a REAL
 * executable fixture (a shell script streaming pi JSON-mode events), and
 * admission uses the REAL AdmissionController wrapped in a counting
 * decorator that delegates every call.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  MAX_PARALLEL_TASKS,
  PER_TASK_OUTPUT_CAP,
  applyChainPrevious,
  createSubagentTool,
  getFinalOutput,
  truncateParallelOutput,
} from "../../extensions/subagent/engine.ts";
import { builtinSubagentAgents } from "../../extensions/subagent/tool.ts";
import { AdmissionController } from "../../src/gateway/AdmissionController.ts";

// --- pure-function tests ---------------------------------------------------

test("subagent: built-in agents map 1:1 from ROLE_PROMPTS", () => {
  const agents = builtinSubagentAgents();
  const names = agents.map((a) => a.name).sort();
  assert.deepEqual(names, ["planner", "reviewer", "scout", "worker"]);
  for (const agent of agents) {
    assert.ok(agent.systemPrompt.trim().length > 0, `${agent.name} has a non-empty prompt`);
  }
  const scout = agents.find((a) => a.name === "scout")!;
  assert.ok(scout.description.toLowerCase().includes("read-only"), "scout is read-only");
  assert.ok(!scout.tools!.includes("edit"), "scout has no edit tool");
  assert.ok(scout.tools!.includes("read"), "scout can read");
});

test("subagent: applyChainPrevious substitutes every {previous} occurrence", () => {
  const out = applyChainPrevious("First: {previous}, Second: {previous}", "payload");
  assert.ok(!out.includes("{previous}"));
  assert.equal(out.match(/payload/g)?.length, 2);
});

test("subagent: applyChainPrevious caps the handoff at PER_TASK_OUTPUT_CAP (INV-001)", () => {
  const huge = "x".repeat(PER_TASK_OUTPUT_CAP + 10_000);
  const out = applyChainPrevious("Process: {previous}", huge);
  const inserted = out.slice("Process: ".length);
  assert.ok(inserted.length <= PER_TASK_OUTPUT_CAP, "handoff capped");
});

test("subagent: truncateParallelOutput passes short output through untouched", () => {
  const small = "all good";
  assert.equal(truncateParallelOutput(small), small);
});

test("subagent: truncateParallelOutput bounds long output and marks the omission", () => {
  const huge = "y".repeat(PER_TASK_OUTPUT_CAP + 5_000);
  const out = truncateParallelOutput(huge);
  assert.ok(Buffer.byteLength(out, "utf8") <= PER_TASK_OUTPUT_CAP + 512, "bounded");
  assert.ok(out.includes("[Output truncated:"), "omission marked");
});

test("subagent: getFinalOutput returns the last assistant text", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "q" }] },
    { role: "assistant", content: [{ type: "text", text: "first" }] },
    { role: "assistant", content: [{ type: "text", text: "last" }] },
  ] as never[];
  assert.equal(getFinalOutput(messages), "last");
});

// --- deterministic tool-level tests ----------------------------------------

/** Minimal ExtensionContext stand-in: plain data, no behavior mocked. */
function testCtx(cwd: string, model?: { provider: string; id: string }) {
  return {
    cwd,
    hasUI: false,
    isProjectTrusted: () => true,
    ...(model ? { model } : {}),
  } as never;
}

test("subagent: more than MAX_PARALLEL_TASKS tasks is rejected without spawning", async () => {
  let spawned = 0;
  const tool = createSubagentTool({
    invocation: () => {
      spawned++;
      return { command: "/nonexistent", args: [] };
    },
  });
  const tasks = Array.from({ length: MAX_PARALLEL_TASKS + 1 }, (_, i) => ({ agent: "worker", task: `t${i}` }));
  const result = await tool.execute("call-1", { tasks } as any, undefined, undefined, testCtx(os.tmpdir()));
  assert.equal(spawned, 0, "no child process spawned");
  const text = (result.content[0] as { text: string }).text;
  assert.ok(text.includes("Too many parallel tasks"), text);
});

// --- real subprocess tests (fake pi binary fixture) -------------------------

function writeFakePiBinary(dir: string, body: string): string {
  const script = path.join(dir, "fake-pi");
  fs.writeFileSync(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return script;
}

test("subagent: single mode captures the child's final output and re-emits tool events", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-"));
  try {
    const script = writeFakePiBinary(
      dir,
      [
        'echo \'{"type":"tool_execution_start","toolName":"read","args":{"path":"README.md"},"toolCallId":"c1"}\'',
        'echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"fake child result"}],"usage":{"input":5,"output":7,"totalTokens":12},"model":"fake-model"}}\'',
        'echo "DEPTH=$PI_MISSION_DEPTH" >&2',
      ].join("\n"),
    );
    const events = [] as { channel: string; data: Record<string, unknown> }[];
    let childArgs: string[] = [];
    const tool = createSubagentTool({
      events: { emit: (channel, data) => events.push({ channel, data: data as Record<string, unknown> }) },
      invocation: (args) => {
        childArgs = args;
        return { command: script, args: [] };
      },
      builtinAgents: builtinSubagentAgents(),
    });
    const result = await tool.execute(
      "call-2",
      { agent: "worker", task: "do the thing" } as any,
      undefined,
      undefined,
      testCtx(dir),
    );
    const text = (result.content[0] as { text: string }).text;
    assert.ok(text.includes("fake child result"), `output captured: ${text}`);

    // P1: child argv carries --no-extensions (no nested runtime).
    assert.ok(childArgs.includes("--no-extensions"), "child argv has --no-extensions");
    assert.ok(childArgs.includes("Task: do the thing"), "task passed as argv");

    // P4: child tool activity re-emitted on the pi event bus.
    const subagentEvents = events.filter((e) => e.channel === "subagents:tool_call");
    assert.equal(subagentEvents.length, 1);
    assert.equal(subagentEvents[0]!.data.toolName, "read");
    assert.equal(subagentEvents[0]!.data.agent, "worker");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("subagent: child runs with PI_MISSION_DEPTH=1 (no nested mission custody)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-"));
  try {
    const depthFile = path.join(dir, "depth.txt");
    // Concatenation (not one template): node's TS stripper misparses ${V:-x}.
    const script = writeFakePiBinary(dir, `echo "DEPTH=$PI_MISSION_DEPTH" > ${depthFile}`);
    const tool = createSubagentTool({
      invocation: (args) => ({ command: script, args }),
      builtinAgents: builtinSubagentAgents(),
    });
    await tool.execute("call-3", { agent: "worker", task: "t" } as any, undefined, undefined, testCtx(dir));
    const depth = fs.readFileSync(depthFile, "utf8").trim();
    assert.equal(depth, "DEPTH=1", "child env carries the mission-depth marker");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("subagent: abort signal terminates the child and surfaces the abort", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-"));
  try {
    // exec so SIGTERM lands on the sleep itself (a bare `sleep 30` child keeps
    // the stdout pipe open after the shell dies and stalls the abort path).
    const script = writeFakePiBinary(
      dir,
      'exec sleep 30\necho \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"late"}]}}\'',
    );
    const tool = createSubagentTool({
      invocation: (args) => ({ command: script, args }),
      builtinAgents: builtinSubagentAgents(),
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 300);
    const run = tool.execute(
      "call-4",
      { agent: "worker", task: "t" } as any,
      controller.signal,
      undefined,
      testCtx(dir),
    );
    // pi 1.8.0 engine contract: an aborted child resolves with a failed
    // result (status "aborted") instead of rejecting the tool call.
    const result = await run;
    clearTimeout(timer);
    const details = result.details as { isError?: boolean; results?: { status?: string; errorMessage?: string }[] };
    assert.equal(details.isError, true, "aborted result flags isError");
    assert.equal(details.results?.[0]?.status, "aborted");
    assert.match(details.results?.[0]?.errorMessage ?? "", /aborted/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("subagent: --model is dropped for providers the child cannot resolve (P10)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-"));
  try {
    const script = writeFakePiBinary(
      dir,
      'echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}\'',
    );
    let childArgs: string[] = [];
    const tool = createSubagentTool({
      // The runtime's own code-registered provider (inferweave) is absent in
      // a --no-extensions child; everything else resolves.
      modelAvailableToChild: (model) => !model.startsWith("inferweave/"),
      invocation: (args) => {
        childArgs = args;
        return { command: script, args };
      },
      builtinAgents: builtinSubagentAgents(),
    });
    await tool.execute(
      "call-p10a",
      { agent: "worker", task: "t" } as any,
      undefined,
      undefined,
      testCtx(dir, { provider: "inferweave", id: "qwen3" }),
    );
    assert.ok(!childArgs.includes("--model"), "unresolvable provider model dropped");
    assert.ok(!childArgs.includes("inferweave/qwen3"));

    await tool.execute(
      "call-p10b",
      { agent: "worker", task: "t" } as any,
      undefined,
      undefined,
      testCtx(dir, { provider: "anthropic", id: "claude-x" }),
    );
    const i = childArgs.indexOf("--model");
    assert.ok(i >= 0 && childArgs[i + 1] === "anthropic/claude-x", "resolvable model passed through");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("subagent: aborting while queued for admission returns at once and leaks no slot (P11)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-"));
  try {
    const script = writeFakePiBinary(dir, 'echo "child-ran"');
    const real = new AdmissionController({ maxConcurrency: 1, jitterMs: 0 });
    let held = 0;
    const counting = {
      acquire: async (opts?: { signal?: AbortSignal }) => {
        const slot = await real.acquire(opts);
        held++;
        return {
          release: () => {
            held--;
            slot.release();
          },
        };
      },
    };
    // Saturate the single slot so the tool queues in waitForSlot.
    const blocker = await real.acquire();
    const tool = createSubagentTool({
      admission: counting,
      invocation: (args) => ({ command: script, args }),
      builtinAgents: builtinSubagentAgents(),
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 150);
    const started = Date.now();
    const run = tool.execute(
      "call-p11",
      { agent: "worker", task: "t" } as any,
      controller.signal,
      undefined,
      testCtx(dir),
    );
    await assert.rejects(run, /aborted/i);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `abort while queued returned promptly (${elapsed}ms)`);
    clearTimeout(timer);

    // Free the blocker: the late acquire must resolve and self-release.
    blocker.release();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(held, 0, "no admission slot leaked by the abandoned acquire");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("subagent: admission slot is held during the child and released after", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-"));
  try {
    const script = writeFakePiBinary(
      dir,
      'echo \'{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"admitted"}]}}\'',
    );
    const real = new AdmissionController({ maxConcurrency: 2, jitterMs: 0 });
    let held = 0;
    let maxHeld = 0;
    const tool = createSubagentTool({
      // Counting decorator over the REAL controller; every call delegates.
      admission: {
        acquire: async (opts) => {
          const slot = await real.acquire(opts);
          held++;
          maxHeld = Math.max(maxHeld, held);
          return {
            release: () => {
              held--;
              slot.release();
            },
          };
        },
      },
      invocation: (args) => ({ command: script, args }),
      builtinAgents: builtinSubagentAgents(),
    });
    const result = await tool.execute(
      "call-5",
      { agent: "worker", task: "t" } as any,
      undefined,
      undefined,
      testCtx(dir),
    );
    assert.ok((result.content[0] as { text: string }).text.includes("admitted"));
    assert.equal(maxHeld, 1, "slot held exactly once during the child");
    assert.equal(held, 0, "slot released after the child exited");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
