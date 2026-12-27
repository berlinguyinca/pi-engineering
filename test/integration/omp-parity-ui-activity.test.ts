/**
 * Phase 6: the UI-facing worker activity of the omp path equals the legacy executor's. A mission agent task runs
 * through `realBackends` (the production seam the mission UI is fed from) on the legacy `PiWorkerExecutor` and on a
 * REAL omp (gated on OMP_BIN), both against the same scripted model over real HTTP. The activity each emits through
 * `onActivity` is normalized and compared.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { resolveGatewayConfig } from "../../src/gateway/config.ts";
import { selectOmpWorker } from "../../src/omp/selectWorker.ts";
import { ContextHandoffTrigger } from "../../src/orchestration/contextHandoffTrigger.ts";
import { realBackends } from "../../src/orchestration/realBackends.ts";
import type { HandoffRecord } from "../../src/runtime/host/handoffKinds.ts";
import { PiWorkerExecutor } from "../../src/workers/PiWorkerExecutor.ts";
import type { WorkerActivity, WorkerExecutor } from "../../src/workers/WorkerExecutor.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";
import { engineerModelScript, realOmpEnv, startOfflineOmp } from "../support/ompOffline.ts";
import { startScriptedModel } from "../support/scriptedModelServer.ts";

const skip = realOmpEnv() ? false : "UNVERIFIED: OMP_BIN not set; no real omp available";
const ADD_OK = "export function add(a, b) {\n  return a + b;\n}\n";
const scratch = mkdtempSync(join(tmpdir(), "pe-parity-ui-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const normalize = (events: WorkerActivity[]): string[] =>
  events.map((e) =>
    [
      e.kind,
      e.phase ?? "-",
      e.toolName ?? "-",
      e.toolTarget ?? "-",
      e.toolCommand ?? "-",
      e.summary,
      e.context ? `${e.context.model}:${e.context.tokens}/${e.context.window}` : "-",
    ].join(" | "),
  );

function legacyAgentDir(baseUrl: string): string {
  const dir = mkdtempSync(join(scratch, "legacy-agent-"));
  writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        pelocal: {
          baseUrl,
          api: "openai-completions",
          apiKey: "sk-local-not-used",
          compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: "max_tokens" },
          models: [
            {
              id: "scripted",
              name: "scripted",
              reasoning: false,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 4096,
            },
          ],
        },
      },
    }),
  );
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ defaultProvider: "pelocal", defaultModel: "scripted", enabledModels: ["pelocal/scripted"] }),
  );
  return dir;
}

/**
 * Feed the context signals of a run to the real handoff trigger, exactly as the orchestrator does
 * (`observeContinuitySignals`), with thresholds set so the scripted usage crosses preferred then emergency.
 */
async function triggerRecords(events: WorkerActivity[]): Promise<Array<Record<string, unknown>>> {
  const records: Array<Record<string, unknown>> = [];
  const trigger = new ContextHandoffTrigger({
    thresholdsFor: () => ({ soft: 0.0001, preferred: 0.004, emergency: 0.005 }),
    requestCheckpoint: async () => true,
    latestCheckpointSha: () => "d".repeat(40),
    addHandoff: (record) => {
      records.push(record as unknown as Record<string, unknown>);
      return record as unknown as HandoffRecord;
    },
    endpoint: () => ({ sessionId: "sess-1", generation: 0 }),
    report: () => {},
  });
  for (const e of events) {
    if (!e.context) continue;
    await trigger.observe({ missionId: "m-1", taskId: "t-1", executionId: "e-1", ...e.context });
    await trigger.safePoint("e-1");
  }
  return records.map(({ id: _id, createdAt: _createdAt, ...rest }) => rest);
}

async function capture(worker: WorkerExecutor, cwd: string): Promise<WorkerActivity[]> {
  const events: WorkerActivity[] = [];
  const backends = realBackends({
    worker,
    verifier: {} as never,
    artifacts: {} as never,
    git: null,
    cwd,
  });
  const run = await backends.agent.runAgent({
    role: "implementer",
    objective: "implement add",
    worktree: cwd,
    signal: new AbortController().signal,
    onActivity: (event) => events.push(event),
  });
  assert.equal(run.exitStatus, "succeeded", run.error);
  return events;
}

async function legacyEvents(): Promise<WorkerActivity[]> {
  const fx = await makeFixtureRepo();
  const server = await startScriptedModel(engineerModelScript({ implement: ADD_OK }));
  try {
    const worker = new PiWorkerExecutor({
      agentDir: legacyAgentDir(server.baseUrl),
      aps: false,
      gatewayConfig: resolveGatewayConfig({ enabled: false }),
    });
    return await capture(worker, fx.root);
  } finally {
    await server.close();
    await fx.cleanup();
  }
}

async function ompEvents(): Promise<WorkerActivity[]> {
  const fx = await makeFixtureRepo();
  const offline = await startOfflineOmp(engineerModelScript({ implement: ADD_OK }));
  try {
    const picked = await selectOmpWorker(
      () => ({
        run: async () => {
          throw new Error("the legacy executor must never run");
        },
      }),
      offline.env,
    );
    assert.equal(picked?.selection.path, "omp");
    return await capture(picked!.executor, fx.root);
  } finally {
    await offline.close();
    await fx.cleanup();
  }
}

describe("UI-facing worker activity: omp path equals legacy (real omp)", { skip, timeout: 300_000 }, () => {
  it("the normalized activity sequence is identical", async () => {
    const legacy = await legacyEvents();
    const omp = await ompEvents();
    const l = normalize(legacy);
    assert.ok(l.length >= 4, `legacy emitted UI-facing activity (${l.length})`);
    assert.ok(
      l.some((line) => line.startsWith("tool | started | write")),
      "the run includes a write tool",
    );
    assert.deepEqual(normalize(omp), l, "same UI-facing activity events, in the same order, with the same shapes");
    const legacyHandoffs = await triggerRecords(legacy);
    assert.ok(legacyHandoffs.length >= 1, "the scripted usage fires the context-threshold trigger on legacy");
    assert.deepEqual(await triggerRecords(omp), legacyHandoffs, "the trigger fires identically on the omp path");
    // Negative control: without the context signals the same runs fire nothing, so the records above come from them.
    const stripped = (events: WorkerActivity[]): WorkerActivity[] => events.filter((a) => a.context === undefined);
    assert.deepEqual(await triggerRecords(stripped(legacy)), [], "no context usage, no handoff (legacy)");
    assert.deepEqual(await triggerRecords(stripped(omp)), [], "no context usage, no handoff (omp)");
  });
});
