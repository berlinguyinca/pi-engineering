import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Ledger } from "../../src/ledger/Ledger.ts";
import {
  LedgerEvidencePolicy,
  LedgerRunExecutor,
  LedgerRunQueue,
  workerBackend,
} from "../../src/work/ledgerRunExecutor.ts";
import type {
  EvidencePolicy,
  EvidencePolicyInput,
  EvidencePolicyVerdict,
  RunBackend,
  RunExecutor,
  RunHandle,
  RunOutcome,
  RunQueue,
  RunRequest,
  RunStatus,
} from "../../src/work/runExecutor.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";
import type { WorkerRequest } from "../../src/workers/WorkerExecutor.ts";

describe("RunExecutor interface (MEF Phase 3)", () => {
  it("defines the expected backend kinds", () => {
    const backends: RunBackend[] = ["agent", "process", "review", "integration", "validation", "research"];
    assert.equal(backends.length, 6);
  });

  it("defines the expected run statuses", () => {
    const statuses: RunStatus[] = ["PENDING", "RUNNING", "SUCCEEDED", "FAILED", "CANCELED"];
    assert.equal(statuses.length, 5);
  });

  it("a mock executor satisfies the RunExecutor contract", async () => {
    const active = new Map<string, RunHandle>();

    const mock: RunExecutor = {
      async dispatch(request: RunRequest): Promise<RunHandle> {
        const outcome: RunOutcome = { runId: request.runId, status: "SUCCEEDED" };
        const handle: RunHandle = {
          runId: request.runId,
          status: "RUNNING",
          worktree: null,
          backend: request.backend,
          async cancel() {},
          steer(_req: string) {
            return "delivered" as const;
          },
          done: Promise.resolve(outcome),
        };
        active.set(request.runId, handle);
        return handle;
      },
      getActive(runId: string) {
        return active.get(runId);
      },
      listActive() {
        return [...active.values()];
      },
    };

    const handle = await mock.dispatch({
      taskId: "task-1",
      runId: "run-1",
      backend: "agent",
      payload: { prompt: "fix the bug" },
      isolation: "worktree",
      risk: "low",
      authority: { actor: { kind: "system", id: "test" }, generation: 1 },
    });

    assert.equal(handle.runId, "run-1");
    assert.equal(handle.status, "RUNNING");
    assert.equal(mock.getActive("run-1"), handle);
    assert.equal(mock.listActive().length, 1);

    const outcome = await handle.done;
    assert.equal(outcome.status, "SUCCEEDED");
  });

  it("a mock queue satisfies the RunQueue contract", () => {
    const queue: RunQueue = {
      enqueue(_request: RunRequest, _deps: string[]) {
        return 0;
      },
      dequeue() {
        return undefined;
      },
      markStarted(_runId: string) {},
      markCompleted(_runId: string) {},
      hasWriteConflict(_runId: string, _domains: string[]) {
        return false;
      },
    };

    assert.equal(queue.dequeue(), undefined);
    assert.equal(queue.hasWriteConflict("r1", ["src/"]), false);
  });

  it("a mock evidence policy satisfies the EvidencePolicy contract", () => {
    const policy: EvidencePolicy = {
      evaluate(input: EvidencePolicyInput): EvidencePolicyVerdict {
        const unmet = input.criteria.filter(
          (c) => c.required && !input.evidence.some((e) => e.type === c.id && e.status === "pass"),
        );
        return {
          passed: unmet.length === 0,
          blockers: unmet.map((c) => `criteria ${c.id} not met`),
          unmetCriteria: unmet.map((c) => c.id),
        };
      },
    };

    const verdict = policy.evaluate({
      candidate: { id: "c1", headCommit: "abc123" },
      criteria: [
        { id: "tests-pass", description: "All tests pass", required: true },
        { id: "review", description: "Code reviewed", required: false },
      ],
      evidence: [{ type: "tests-pass", status: "pass", summary: "42 tests passed" }],
      risk: "low",
    });

    assert.equal(verdict.passed, true);
    assert.equal(verdict.blockers.length, 0);
  });

  it("evidence policy blocks when required criteria are unmet", () => {
    const policy: EvidencePolicy = {
      evaluate(input: EvidencePolicyInput): EvidencePolicyVerdict {
        const unmet = input.criteria.filter(
          (c) => c.required && !input.evidence.some((e) => e.type === c.id && e.status === "pass"),
        );
        return {
          passed: unmet.length === 0,
          blockers: unmet.map((c) => `criteria ${c.id} not met`),
          unmetCriteria: unmet.map((c) => c.id),
        };
      },
    };

    const verdict = policy.evaluate({
      candidate: { id: "c1" },
      criteria: [{ id: "security-review", description: "Security review required", required: true }],
      evidence: [],
      risk: "high",
    });

    assert.equal(verdict.passed, false);
    assert.equal(verdict.blockers.length, 1);
    assert.deepEqual(verdict.unmetCriteria, ["security-review"]);
  });
});

// ---------------------------------------------------------------------------
// Ledger-backed implementations (issue #750)
// ---------------------------------------------------------------------------

const actor = { type: "system" as const };

async function withLedger<T>(fn: (ledger: Ledger) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "pi-eng-runexec-"));
  try {
    const ledger = await Ledger.create(join(dir, "ledger.jsonl"));
    return await fn(ledger);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function request(overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    taskId: "WI-test",
    runId: "RUN-test1",
    backend: "agent",
    payload: { task: "do the thing", cwd: "/repo" },
    isolation: "none",
    risk: "low",
    authority: { actor: { kind: "system", id: "test" }, generation: 1 },
    ...overrides,
  };
}

describe("LedgerRunExecutor (issue #750)", () => {
  it("records agent.started and agent.completed around a successful run", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const worker = new FakeWorkerExecutor({
        implementer: () => ({ status: "completed", summary: "done", details: { head_commit: "abc123" } }),
      });
      const executor = new LedgerRunExecutor({ ledger, worker });
      const handle = await executor.dispatch(request({ taskId: wi.id }));
      assert.equal(handle.status, "RUNNING");
      const outcome = await handle.done;
      assert.equal(outcome.status, "SUCCEEDED");
      assert.equal(outcome.headCommit, "abc123");
      const events = ledger.events(wi.id);
      const started = events.filter((e) => e.type === "agent.started");
      const completed = events.filter((e) => e.type === "agent.completed");
      assert.equal(started.length, 1);
      assert.equal(completed.length, 1);
      assert.equal(started[0]?.run_id, "RUN-test1");
      assert.equal(completed[0]?.actor.model, "fake");
      assert.equal(executor.getActive("RUN-test1"), undefined);
      assert.equal(executor.listActive().length, 0);
    });
  });

  it("records agent.failed when the worker fails", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const worker = new FakeWorkerExecutor({
        implementer: () => ({ status: "failed", summary: "boom", error: "tool-loop" }),
      });
      const executor = new LedgerRunExecutor({ ledger, worker });
      const handle = await executor.dispatch(request({ taskId: wi.id }));
      const outcome = await handle.done;
      assert.equal(outcome.status, "FAILED");
      assert.equal(outcome.error, "tool-loop");
      const failed = ledger.events(wi.id).filter((e) => e.type === "agent.failed");
      assert.equal(failed.length, 1);
      assert.equal((failed[0]?.payload as { error?: string }).error, "tool-loop");
    });
  });

  it("fails closed when no backend is registered for the kind", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const executor = new LedgerRunExecutor({ ledger });
      const handle = await executor.dispatch(request({ taskId: wi.id, backend: "review" }));
      const outcome = await handle.done;
      assert.equal(outcome.status, "FAILED");
      assert.match(outcome.error ?? "", /no backend registered/);
      const failed = ledger.events(wi.id).filter((e) => e.type === "agent.failed");
      assert.equal(failed.length, 1);
    });
  });

  it("fails closed for worktree isolation without an allocator", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const worker = new FakeWorkerExecutor({ implementer: () => ({ status: "completed" }) });
      const executor = new LedgerRunExecutor({ ledger, worker });
      const handle = await executor.dispatch(request({ taskId: wi.id, isolation: "worktree" }));
      const outcome = await handle.done;
      assert.equal(outcome.status, "FAILED");
      assert.match(outcome.error ?? "", /worktree/);
    });
  });

  it("passes the allocated worktree to the worker and reports it on the handle", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      let seenCwd: string | undefined;
      let isolated: boolean | undefined;
      const worker = new FakeWorkerExecutor({
        implementer: (req: WorkerRequest) => {
          seenCwd = req.cwd;
          isolated = req.isolatedWorktree;
          return { status: "completed" };
        },
      });
      const executor = new LedgerRunExecutor({
        ledger,
        worker,
        allocateWorktree: async () => ({ path: "/tmp/wt-x", branch: "pi-eng-x" }),
      });
      const handle = await executor.dispatch(request({ taskId: wi.id, isolation: "worktree" }));
      assert.equal(handle.worktree, "/tmp/wt-x");
      const outcome = await handle.done;
      assert.equal(outcome.status, "SUCCEEDED");
      assert.equal(seenCwd, "/tmp/wt-x");
      assert.equal(isolated, true);
    });
  });

  it("cancels a run through its handle and records the cancellation", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      let sawAbort = false;
      const worker = new FakeWorkerExecutor({
        implementer: async (req: WorkerRequest) => {
          await new Promise<void>((resolve) => {
            const t = setInterval(() => {
              if (req.signal?.aborted) {
                sawAbort = true;
                clearInterval(t);
                resolve();
              }
            }, 5);
          });
          return { status: "failed", summary: "aborted", error: "canceled" };
        },
      });
      const executor = new LedgerRunExecutor({ ledger, worker });
      const handle = await executor.dispatch(request({ taskId: wi.id }));
      await handle.cancel();
      const outcome = await handle.done;
      assert.equal(sawAbort, true);
      assert.equal(outcome.status, "CANCELED");
      const failed = ledger.events(wi.id).filter((e) => e.type === "agent.failed");
      assert.equal(failed.length, 1);
    });
  });

  it("times a run out and records the timeout", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const worker = new FakeWorkerExecutor({
        implementer: async (req: WorkerRequest) =>
          new Promise<never>((_, reject) => {
            req.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      });
      const executor = new LedgerRunExecutor({ ledger, worker });
      const handle = await executor.dispatch(request({ taskId: wi.id, timeoutMs: 20 }));
      const outcome = await handle.done;
      assert.equal(outcome.status, "FAILED");
      assert.match(outcome.error ?? "", /timeout/);
    });
  });

  it("steers a run through the backend's onSteer channel", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const steered: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const executor = new LedgerRunExecutor({
        ledger,
        backends: {
          agent: {
            async run(input) {
              await gate;
              return { status: input.signal.aborted ? "canceled" : "completed" };
            },
            onSteer: (message: string) => steered.push(message),
          },
        },
      });
      const handle = await executor.dispatch(request({ taskId: wi.id }));
      assert.equal(handle.steer("look here"), "delivered");
      assert.deepEqual(steered, ["look here"]);
      release();
      await handle.done;
      assert.equal(handle.steer("too late"), "not_running");
    });
  });

  it("workerBackend maps a completed WorkerRun to a succeeded result", async () => {
    const worker = new FakeWorkerExecutor({
      implementer: () => ({ status: "completed", summary: "ok", evidence_refs: ["EVID-1"] }),
    });
    const backend = workerBackend(worker);
    const result = await backend.run({
      request: request({ payload: { task: "t", role: "implementer", cwd: "/repo" } }),
      worktree: null,
      signal: new AbortController().signal,
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.evidenceRefs, ["EVID-1"]);
    assert.equal(result.model, "fake");
  });

  it("never lets a missionId reach the worker request", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      let seenKeys: string[] = [];
      const worker = new FakeWorkerExecutor({
        implementer: (req: WorkerRequest) => {
          seenKeys = Object.keys(req);
          return { status: "completed" };
        },
      });
      const executor = new LedgerRunExecutor({ ledger, worker });
      const handle = await executor.dispatch(request({ taskId: wi.id }));
      await handle.done;
      assert.equal(seenKeys.includes("missionId"), false);
    });
  });
});

describe("LedgerRunQueue (issue #750)", () => {
  it("waits for dependencies recorded as completed Ledger tasks", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const dep = await ledger.createTask(wi.id, "dep", "implementation", "low", actor);
      const queue = new LedgerRunQueue({ ledger });
      const req = request({ taskId: wi.id, runId: "RUN-q1" });
      queue.enqueue(req, [dep.id]);
      assert.equal(queue.dequeue(), undefined, "blocked while the dependency is not completed");
      await ledger.setTaskStatus(dep.id, "completed", wi.id, actor);
      const dequeued = queue.dequeue();
      assert.equal(dequeued?.runId, "RUN-q1");
      assert.equal(queue.dequeue(), undefined);
    });
  });

  it("detects write conflicts through task scope paths", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const a = await ledger.createTask(wi.id, "a", "implementation", "low", actor, ["src/core/"]);
      const b = await ledger.createTask(wi.id, "b", "implementation", "low", actor, ["src/core/util.ts"]);
      const disjoint = await ledger.createTask(wi.id, "c", "implementation", "low", actor, ["docs/"]);
      const queue = new LedgerRunQueue({ ledger });
      queue.enqueue(request({ taskId: a.id, runId: "RUN-a" }), []);
      queue.enqueue(request({ taskId: b.id, runId: "RUN-b" }), []);
      queue.enqueue(request({ taskId: disjoint.id, runId: "RUN-c" }), []);
      assert.equal(queue.dequeue()?.runId, "RUN-a");
      queue.markStarted("RUN-a");
      assert.equal(queue.hasWriteConflict("RUN-b", ["src/core/"]), true);
      assert.equal(queue.hasWriteConflict("RUN-c", ["docs/"]), false);
      // RUN-b is blocked by the conflict; RUN-c is not.
      assert.equal(queue.dequeue()?.runId, "RUN-c");
      queue.markCompleted("RUN-a");
      assert.equal(queue.dequeue()?.runId, "RUN-b");
    });
  });

  it("treats a completed work item as a satisfied dependency", async () => {
    await withLedger(async (ledger) => {
      const done = await ledger.createWorkItem("done", "low", ["."], actor);
      await ledger.updateWorkItem(done.id, { status: "COMPLETED" }, actor);
      const queue = new LedgerRunQueue({ ledger });
      queue.enqueue(request({ runId: "RUN-d" }), [done.id]);
      assert.equal(queue.dequeue()?.runId, "RUN-d");
    });
  });
});

describe("LedgerEvidencePolicy (issue #750)", () => {
  const policy = new LedgerEvidencePolicy();

  it("passes when every required criterion has passing evidence", () => {
    const verdict = policy.evaluate({
      candidate: { id: "c1", headCommit: "abc" },
      criteria: [
        { id: "tests-pass", description: "tests", required: true },
        { id: "review", description: "review", required: false },
      ],
      evidence: [{ type: "tests-pass", status: "pass", summary: "42 passed" }],
      risk: "low",
    });
    assert.equal(verdict.passed, true);
    assert.deepEqual(verdict.blockers, []);
  });

  it("blocks when a required criterion has no evidence", () => {
    const verdict = policy.evaluate({
      candidate: { id: "c1" },
      criteria: [{ id: "security-review", description: "sec", required: true }],
      evidence: [],
      risk: "medium",
    });
    assert.equal(verdict.passed, false);
    assert.deepEqual(verdict.unmetCriteria, ["security-review"]);
    assert.match(verdict.blockers[0] ?? "", /no evidence/);
  });

  it("treats skip and fail as unmet for required criteria", () => {
    const verdict = policy.evaluate({
      candidate: { id: "c1" },
      criteria: [{ id: "verify", description: "v", required: true }],
      evidence: [
        { type: "verify", status: "skip", summary: "skipped" },
        { type: "other", status: "fail", summary: "bad" },
      ],
      risk: "low",
    });
    assert.equal(verdict.passed, false);
    assert.match(verdict.blockers[0] ?? "", /no passing evidence/);
  });

  it("blocks high-risk completion on any failed evidence, even non-required", () => {
    const verdict = policy.evaluate({
      candidate: { id: "c1" },
      criteria: [{ id: "tests", description: "t", required: false }],
      evidence: [{ type: "tests", status: "fail", summary: "3 failed" }],
      risk: "high",
    });
    assert.equal(verdict.passed, false);
    assert.match(verdict.blockers.join(" "), /blocks high-risk completion/);
  });

  it("allows failed evidence at low risk when no required criterion is unmet", () => {
    const verdict = policy.evaluate({
      candidate: { id: "c1" },
      criteria: [],
      evidence: [{ type: "lint", status: "fail", summary: "warnings" }],
      risk: "low",
    });
    assert.equal(verdict.passed, true);
  });
});

describe("coverage: uncovered branches (issue #750)", () => {
  it("workerBackend accepts a string payload as the task", async () => {
    const worker = new FakeWorkerExecutor({
      implementer: () => ({ status: "completed" }),
    });
    const backend = workerBackend(worker);
    const result = await backend.run({
      request: request({ payload: "simple task" }),
      worktree: { path: "/tmp/wt", branch: "b" },
      signal: new AbortController().signal,
    });
    assert.equal(result.status, "completed");
  });

  it("workerBackend fails when no cwd is available", async () => {
    const worker = new FakeWorkerExecutor({
      implementer: () => ({ status: "completed" }),
    });
    const backend = workerBackend(worker);
    const result = await backend.run({
      request: request({ payload: { task: "t" } }),
      worktree: null,
      signal: new AbortController().signal,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.error, "no-cwd");
  });

  it("handles worktree allocation errors", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const executor = new LedgerRunExecutor({
        ledger,
        backends: {
          agent: {
            async run() {
              return { status: "completed" };
            },
          },
        },
        allocateWorktree: async () => {
          throw new Error("disk full");
        },
      });
      const handle = await executor.dispatch(request({ taskId: wi.id, isolation: "worktree" }));
      const outcome = await handle.done;
      assert.equal(outcome.status, "FAILED");
      assert.match(outcome.error ?? "", /disk full/);
    });
  });

  it("handles worktree allocation returning null", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const executor = new LedgerRunExecutor({
        ledger,
        backends: {
          agent: {
            async run() {
              return { status: "completed" };
            },
          },
        },
        allocateWorktree: async () => null,
      });
      const handle = await executor.dispatch(request({ taskId: wi.id, isolation: "worktree" }));
      const outcome = await handle.done;
      assert.equal(outcome.status, "FAILED");
      assert.match(outcome.error ?? "", /returned no worktree/);
    });
  });

  it("respects an already-aborted signal", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const controller = new AbortController();
      controller.abort();
      const worker = new FakeWorkerExecutor({
        implementer: async (req: WorkerRequest) => {
          if (req.signal?.aborted) throw new Error("aborted");
          return { status: "completed" };
        },
      });
      const executor = new LedgerRunExecutor({ ledger, worker });
      const handle = await executor.dispatch(request({ taskId: wi.id, signal: controller.signal }));
      const outcome = await handle.done;
      assert.equal(outcome.status, "CANCELED");
    });
  });

  it("cancels a run when its signal aborts mid-flight", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const controller = new AbortController();
      const worker = new FakeWorkerExecutor({
        implementer: async (req: WorkerRequest) => {
          await new Promise<void>((resolve) => {
            const t = setInterval(() => {
              if (req.signal?.aborted) {
                clearInterval(t);
                resolve();
              }
            }, 5);
          });
          return { status: "failed", error: "canceled" };
        },
      });
      const executor = new LedgerRunExecutor({ ledger, worker });
      const handle = await executor.dispatch(request({ taskId: wi.id, signal: controller.signal }));
      setTimeout(() => controller.abort(), 10);
      const outcome = await handle.done;
      assert.equal(outcome.status, "CANCELED");
    });
  });

  it("records a plain backend error as FAILED", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const executor = new LedgerRunExecutor({
        ledger,
        backends: {
          agent: {
            async run() {
              throw new Error("backend exploded");
            },
          },
        },
      });
      const handle = await executor.dispatch(request({ taskId: wi.id }));
      const outcome = await handle.done;
      assert.equal(outcome.status, "FAILED");
      assert.match(outcome.error ?? "", /backend exploded/);
    });
  });

  it("emits heartbeats at the configured interval", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      let resolve!: () => void;
      const gate = new Promise<void>((r) => {
        resolve = r;
      });
      const worker = new FakeWorkerExecutor({
        implementer: async () => {
          await gate;
          return { status: "completed" };
        },
      });
      const executor = new LedgerRunExecutor({ ledger, worker, heartbeatIntervalMs: 10 });
      const handle = await executor.dispatch(request({ taskId: wi.id }));
      await new Promise((r) => setTimeout(r, 25));
      resolve();
      await handle.done;
      const heartbeats = ledger.events(wi.id).filter((e) => e.type === "agent.heartbeat");
      assert.ok(heartbeats.length >= 1, "at least one heartbeat emitted");
    });
  });

  it("handles a backend returning canceled status", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const executor = new LedgerRunExecutor({
        ledger,
        backends: {
          agent: {
            async run() {
              return { status: "canceled", error: "user cancel" };
            },
          },
        },
      });
      const handle = await executor.dispatch(request({ taskId: wi.id }));
      const outcome = await handle.done;
      assert.equal(outcome.status, "CANCELED");
      assert.equal(outcome.error, "user cancel");
    });
  });

  it("tracks running runs in the queue", async () => {
    await withLedger(async (ledger) => {
      const wi = await ledger.createWorkItem("goal", "low", ["."], actor);
      const task = await ledger.createTask(wi.id, "t", "implementation", "low", actor, ["src/"]);
      const queue = new LedgerRunQueue({ ledger });
      queue.enqueue(request({ taskId: task.id, runId: "RUN-r1" }), []);
      queue.dequeue();
      queue.markStarted("RUN-r1");
      assert.deepEqual(queue.runningRunIds(), ["RUN-r1"]);
      queue.markCompleted("RUN-r1");
      assert.deepEqual(queue.runningRunIds(), []);
    });
  });
});
