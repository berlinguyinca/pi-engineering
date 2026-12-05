/**
 * E06 captures a terminal worker failure at one seam, and E05 built the durable sink for it
 * (`createSessionErrorWriter`). Neither was ever connected: no site supplied `PiWorkerExecutor`'s
 * `workerErrorWriter`, so the seam called `undefined?.` and every worker failure was swallowed
 * before it reached a stream. These tests arm the sink the way production must — through the
 * runtime namespace, after the namespace exists — and require the occurrence to land durably.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { resolveGatewayConfig } from "../../src/gateway/config.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { resolveWorktreeIdentity } from "../../src/runtime/isolation/WorktreeIdentity.ts";
import { workerErrorSink } from "../../src/runtime/isolation/workerErrorSink.ts";
import { CommandVerifier } from "../../src/verify/Verifier.ts";
import {
  PiWorkerExecutor,
  recordWorkerFailure,
  workerFailureContext,
} from "../../src/workers/PiWorkerExecutor.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";

const cleanups: Array<() => Promise<void> | void> = [];
after(async () => {
  for (const fn of cleanups) await fn();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });
  return dir;
}

/** A provider that always answers 500 — the terminal failure E06 exists to record. */
async function alwaysFailingProvider(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "upstream exploded", code: "server_error" } })));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

/** An agent dir whose only model is the failing probe. */
function probeAgentDir(baseUrl: string): string {
  const dir = tempDir("pi-sink-agent-");
  writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        probe: { baseUrl, api: "openai-completions", apiKey: "k", models: [{ id: "probe-model", contextWindow: 100_000, maxTokens: 4096 }] },
      },
    }),
  );
  writeFileSync(join(dir, "note.txt"), "read me\n");
  return dir;
}

function occurrences(file: string): any[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null; // a torn tail is another run's problem, not this assertion's
      }
    })
    .filter((event) => event !== null && event.type === "error.occurrence");
}

/** The capture is fire-and-forget by design, so the assertion waits on the file, not on a tick. */
async function occurrencesWithin(file: string, budgetMs = 4000): Promise<any[]> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const found = occurrences(file);
    if (found.length > 0) return found;
    if (Date.now() >= deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function sinkExecutor(eventsDir: string, agentDir: string, arm: boolean, worktreeId = "wt-unit") {
  const executor = new PiWorkerExecutor({
    agentDir,
    aps: false,
    gatewayConfig: resolveGatewayConfig({ enabled: false }),
    transientSleep: async () => {},
    transientRand: () => 0,
  });
  if (arm) executor.setWorkerErrorWriter(workerErrorSink({ eventsDir, worktreeId, projectId: "repo-unit", sessionId: "fallback-session" }));
  return executor;
}

const FAILING_RUN = { role: "implementer" as const, task: "t", tools: ["read"], sessionId: "w-1", modelOverride: { provider: "probe", id: "probe-model" } };

describe("worker error sink wiring (E06 capture reaches E05 storage)", () => {
  it("records a terminal worker failure into the request's own session stream once the sink is armed", async () => {
    const provider = await alwaysFailingProvider();
    cleanups.push(provider.close);
    const eventsDir = join(tempDir("pi-sink-events-"), "events");
    const agentDir = probeAgentDir(provider.baseUrl);
    const run = await sinkExecutor(eventsDir, agentDir, true).run({ ...FAILING_RUN, cwd: agentDir });
    assert.notEqual(run.result.status, "completed", `a 500-everywhere provider must not complete: ${run.result.summary}`);

    const events = await occurrencesWithin(join(eventsDir, "w-1.jsonl"));
    assert.ok(events.length > 0, "the terminal failure reached no error.occurrence event");
    const payload = events[0].payload;
    assert.match(String(payload.summary ?? payload.message ?? ""), /upstream exploded|server_error|implementer/, "the event does not describe the failure");
    assert.equal(events[0].worker_id, "implementer", "scope maps the role onto the event");
    assert.equal(events[0].project_id, "repo-unit", "scope carries the project the writer was bound to");
  });

  it("captures nothing when the sink is unarmed, which is why production must arm it", async () => {
    const provider = await alwaysFailingProvider();
    cleanups.push(provider.close);
    const eventsDir = join(tempDir("pi-sink-unarmed-"), "events");
    const agentDir = probeAgentDir(provider.baseUrl);
    await sinkExecutor(eventsDir, agentDir, false).run({ ...FAILING_RUN, cwd: agentDir });
    assert.deepEqual(occurrences(join(eventsDir, "w-1.jsonl")), [], "an unarmed seam must write nothing, not guess a stream");
  });

  it("arms the sink on the production runtime path, where the executor is built before the namespace exists", async () => {
    const stateRoot = tempDir("pi-sink-state-");
    const savedState = process.env.PI_ENGINEERING_STATE_DIR;
    const savedOverride = process.env.PI_ENGINEERING_ORCHESTRATION_DIR;
    process.env.PI_ENGINEERING_STATE_DIR = stateRoot;
    delete process.env.PI_ENGINEERING_ORCHESTRATION_DIR;
    const provider = await alwaysFailingProvider();
    cleanups.push(provider.close);
    try {
      const fx = await makeFixtureRepo();
      cleanups.push(fx.cleanup);
      const agentDir = probeAgentDir(provider.baseUrl);
      // Exactly how EngineeringRuntime builds its worker in production: no writer at construction.
      const executor = new PiWorkerExecutor({
        agentDir,
        aps: false,
        gatewayConfig: resolveGatewayConfig({ enabled: false }),
        transientSleep: async () => {},
        transientRand: () => 0,
      });
      const rt = await EngineeringRuntime.open({ cwd: fx.root, worker: executor, verifier: new CommandVerifier() });
      try {
        assert.ok(rt.runtimeBinding?.eventsDir, "the worktree namespace has an events dir to write into");
        const identity = await resolveWorktreeIdentity(fx.root);
        assert.equal(rt.runtimeBinding?.identity.worktreeId, identity.worktreeId);
        await rt.worker.run({ ...FAILING_RUN, sessionId: "rt-1", cwd: fx.root });
        const events = await occurrencesWithin(join(rt.runtimeBinding!.eventsDir!, "rt-1.jsonl"));
        assert.ok(events.length > 0, "opening the runtime armed no error sink for its worker");
        assert.equal(events[0].project_id, identity.repoId, "the occurrence is scoped to the repository identity, not a guess");
      } finally {
        await rt.close();
      }
    } finally {
      if (savedState === undefined) delete process.env.PI_ENGINEERING_STATE_DIR;
      else process.env.PI_ENGINEERING_STATE_DIR = savedState;
      if (savedOverride === undefined) delete process.env.PI_ENGINEERING_ORCHESTRATION_DIR;
      else process.env.PI_ENGINEERING_ORCHESTRATION_DIR = savedOverride;
    }
  });

  it("binds one writer per request session and keeps a repeated occurrence idempotent", async () => {
    const eventsDir = join(tempDir("pi-sink-scope-"), "events");
    mkdirSync(eventsDir, { recursive: true });
    const factory = workerErrorSink({ eventsDir, worktreeId: "wt-scope", projectId: "repo-scope", sessionId: "fallback-session" });
    const req = { role: "verifier", task: "t", tools: [], cwd: eventsDir, sessionId: "per-request", runId: "run-9", workItemId: "task-7" } as any;
    const writer = factory(req);
    assert.ok(writer, "the factory hands out a writer for the request");
    const ctx = workerFailureContext(req, { provider: "probe", id: "probe-model" } as any, 1);
    assert.equal(await recordWorkerFailure(writer, ctx, new Error("socket hang up")), true, "the writer refused the occurrence");

    const file = join(eventsDir, "per-request.jsonl");
    const first = occurrences(file);
    assert.equal(first.length, 1, `one failure records one occurrence: ${first.length}`);
    assert.equal(first[0].run_id, "run-9");
    assert.equal(first[0].worker_id, "task-7", "the request's work item is the worker scope");

    const kept = await writer!.record(first[0].payload); // the same occurrence again (a retry of record(), not a new failure)
    assert.ok(kept, "a replayed record stays idempotent rather than refusing");
    assert.equal(occurrences(file).length, 1, "a replay must not append a second line");
    assert.ok(!existsSync(join(eventsDir, "fallback-session.jsonl")), "the fallback session id is only used when the request has none");
    assert.ok(factory({ ...req, sessionId: undefined }), "a request without a session id still gets the runtime's own stream");
  });
});
