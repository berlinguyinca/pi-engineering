import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
