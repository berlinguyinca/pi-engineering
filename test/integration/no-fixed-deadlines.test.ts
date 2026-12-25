/**
 * Missions are not bound by fixed wall-clock windows (owner: "if it takes 8h,
 * then it takes 8h"). A worker runs as long as it shows activity; only a
 * worker that goes silent is treated as hung, and even then it is resumed
 * rather than failed. Waiting on the model gateway is never silence.
 *
 * The windows are shrunk through configuration to a few hundred ms so real
 * child processes can prove the behaviour in real time.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AdmissionController } from "../../src/gateway/AdmissionController.ts";
import { sharedAdmissionController } from "../../src/gateway/config.ts";
import { GitRepo } from "../../src/git/GitRepo.ts";
import {
  type BrokerBackends,
  DEFAULT_WORKER_INACTIVITY_MS,
  ExecutionBroker,
  INACTIVITY_MARKER,
  workerInactivityMs,
  workerTimeoutMs,
} from "../../src/orchestration/broker.ts";
import type { ExecutionOutcome } from "../../src/orchestration/broker.ts";
import { CheckpointManager } from "../../src/orchestration/checkpoints.ts";
import { MissionStore } from "../../src/orchestration/missionStore.ts";
import { Orchestrator } from "../../src/orchestration/orchestrator.ts";
import { MissionOwnership } from "../../src/orchestration/ownership.ts";
import { MissionScheduler } from "../../src/orchestration/scheduler.ts";
import { DEFAULT_WORKSET_POLICY } from "../../src/orchestration/workset.ts";
import { JsonlEventStore } from "../../src/platform/eventstore/jsonl.ts";
import { DEFAULT_GATEWAY_RESILIENCE } from "../../src/resilience/config.ts";
import type { WorkerActivity } from "../../src/workers/WorkerExecutor.ts";
import { WAITING_FOR_INFERENCE_SUMMARY } from "../../src/workers/activity.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";

/**
 * Inactivity window used by the real-process tests. A child `node -e` takes
 * 110-170ms to print its first line on an idle laptop and up to 305ms with
 * V8 coverage on and every core busy (measured, 5 spawns each); the broker's
 * window is already running while the child boots, so the old 300-400ms windows
 * failed whenever the host was loaded (`npm run test:coverage` on the shared CI
 * hosts). 2.5s is ~8x the worst boot measured and still keeps every case in a few
 * seconds.
 */
const WINDOW_MS = 2_500;

/**
 * A real worker process: prints one line every `everyMs` for `forMs` (or stays
 * silent when `everyMs` is 0), then exits. Every printed line is forwarded as
 * worker activity, exactly like tool output from a live agent.
 */
function childWorker(opts: {
  everyMs: number;
  forMs: number;
  signal: AbortSignal;
  onActivity?: (event: WorkerActivity) => void;
}): Promise<ExecutionOutcome> {
  const script =
    opts.everyMs > 0
      ? `const t=setInterval(()=>console.log("tick"),${opts.everyMs});setTimeout(()=>{clearInterval(t);process.exit(0)},${opts.forMs});`
      : `setTimeout(()=>process.exit(0),${opts.forMs});`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    const kill = (): void => {
      child.kill("SIGKILL");
    };
    opts.signal.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", () =>
      opts.onActivity?.({ kind: "tool", phase: "completed", toolName: "bash", summary: "", meaningfulProgress: false }),
    );
    child.on("exit", (code) => {
      opts.signal.removeEventListener("abort", kill);
      resolve({
        executionId: `pid-${child.pid}`,
        exitStatus: code === 0 ? "succeeded" : "failed",
        summary: code === 0 ? "worker finished" : "worker killed",
        artifactRefs: [],
        usage: {},
      });
    });
  });
}

function missionWithTask(store: MissionStore, taskFields: Partial<Parameters<MissionStore["createTask"]>[0]> = {}) {
  const mission = store.createMission({
    title: "long work",
    goal: "long work",
    user_request: "long work",
    repository: ".",
    base_ref: "",
    risk_profile: "low",
    workflow_class: "engineering_review",
  });
  store.transitionMission(mission.mission_id, "CLASSIFYING");
  store.transitionMission(mission.mission_id, "PLANNING");
  store.transitionMission(mission.mission_id, "READY");
  store.transitionMission(mission.mission_id, "EXECUTING");
  const task = store.createTask({
    mission_id: mission.mission_id,
    kind: "agent",
    role: "implementer",
    objective: "long work",
    max_attempts: 1,
    ...taskFields,
  });
  return { mission, task };
}

describe("no fixed mission deadlines: defaults", () => {
  it("has no implicit execution or task wall-clock budget", () => {
    const prev = process.env.PI_ENGINEERING_WORKER_TIMEOUT_MS;
    try {
      delete process.env.PI_ENGINEERING_WORKER_TIMEOUT_MS;
      assert.equal(workerTimeoutMs(), undefined, "no execution has a maximum duration by default");
      assert.equal(DEFAULT_WORKSET_POLICY.maxTaskBudgetMs, undefined, "tasks are never sized by a clock");
      process.env.PI_ENGINEERING_WORKER_TIMEOUT_MS = "60000";
      assert.equal(workerTimeoutMs(), 60_000, "an explicit operator limit still applies");
    } finally {
      if (prev === undefined) delete process.env.PI_ENGINEERING_WORKER_TIMEOUT_MS;
      else process.env.PI_ENGINEERING_WORKER_TIMEOUT_MS = prev;
    }
  });

  it("detects hangs by a generous, configurable inactivity window", () => {
    const prev = process.env.PI_ENGINEERING_WORKER_INACTIVITY_MS;
    try {
      delete process.env.PI_ENGINEERING_WORKER_INACTIVITY_MS;
      assert.equal(workerInactivityMs(), DEFAULT_WORKER_INACTIVITY_MS);
      assert.ok(DEFAULT_WORKER_INACTIVITY_MS >= 60 * 60_000, "an hour of total silence, not a work budget");
      process.env.PI_ENGINEERING_WORKER_INACTIVITY_MS = "120000";
      assert.equal(workerInactivityMs(), 120_000);
    } finally {
      if (prev === undefined) delete process.env.PI_ENGINEERING_WORKER_INACTIVITY_MS;
      else process.env.PI_ENGINEERING_WORKER_INACTIVITY_MS = prev;
    }
  });
});

describe("no fixed mission deadlines: the broker", () => {
  it("lets a worker that keeps making progress run far past the inactivity window", async () => {
    const store = MissionStore.open(JsonlEventStore.inMemory());
    const { mission, task } = missionWithTask(store);
    const broker = new ExecutionBroker({
      store,
      inactivityTimeoutMs: WINDOW_MS,
      inferenceWaiting: () => false,
      backends: {
        agent: {
          runAgent: ({ signal, onActivity }) => childWorker({ everyMs: 40, forMs: 3 * WINDOW_MS, signal, onActivity }),
        },
      },
    });
    const started = Date.now();
    const handle = await broker.execute({
      taskId: task.task_id,
      missionId: mission.mission_id,
      kind: "agent",
      objective: task.objective,
    });
    const outcome = await handle.result();
    assert.equal(outcome.exitStatus, "succeeded", outcome.summary);
    assert.ok(Date.now() - started >= 2 * WINDOW_MS, "ran more than twice as long as the window");
    assert.equal(store.getExecution(handle.executionId)?.status, "SUCCEEDED");
  });

  it("detects a silent (hung) worker by inactivity and kills its process", async () => {
    const store = MissionStore.open(JsonlEventStore.inMemory());
    const { mission, task } = missionWithTask(store);
    const broker = new ExecutionBroker({
      store,
      inactivityTimeoutMs: WINDOW_MS,
      cancellationAckTimeoutMs: 200,
      inferenceWaiting: () => false,
      backends: {
        agent: { runAgent: ({ signal }) => childWorker({ everyMs: 0, forMs: 30_000, signal }) },
      },
    });
    const started = Date.now();
    const handle = await broker.execute({
      taskId: task.task_id,
      missionId: mission.mission_id,
      kind: "agent",
      objective: task.objective,
    });
    const outcome = await handle.result();
    assert.equal(outcome.exitStatus, "failed");
    assert.equal(outcome.error, INACTIVITY_MARKER);
    assert.match(outcome.summary ?? "", /no activity/);
    assert.ok(Date.now() - started < 4 * WINDOW_MS, "a hung worker is caught promptly, not after a work budget");
    assert.equal(store.getExecution(handle.executionId)?.exit_status, INACTIVITY_MARKER);
  });

  it("never treats waiting for inference capacity as a stall", async () => {
    const store = MissionStore.open(JsonlEventStore.inMemory());
    const { mission, task } = missionWithTask(store);
    // A real admission controller holding this process behind a gateway
    // cooldown (a 429 queue_timeout) for far longer than the window.
    const admission = new AdmissionController({ maxConcurrency: 2, jitterMs: 0 });
    const broker = new ExecutionBroker({
      store,
      inactivityTimeoutMs: 300,
      inferenceWaiting: () => {
        const status = admission.status();
        return status.waiting > 0 || status.cooldownMs > 0;
      },
      backends: {
        agent: {
          runAgent: async ({ signal }) => {
            await admission.noteWaitAndSleep(
              { retryAfterMs: 1_500, source: "body", retryable: true, reason: "queue_timeout" },
              { signal },
            );
            return {
              executionId: "after-queue",
              exitStatus: signal.aborted ? "failed" : "succeeded",
              summary: signal.aborted ? "aborted while queued" : "served after the queue",
              artifactRefs: [],
              usage: {},
            };
          },
        },
      },
    });
    const handle = await broker.execute({
      taskId: task.task_id,
      missionId: mission.mission_id,
      kind: "agent",
      objective: task.objective,
    });
    const outcome = await handle.result();
    assert.equal(outcome.exitStatus, "succeeded", outcome.summary);
    assert.equal(outcome.error, undefined);
  });

  it("does not let another caller queued for capacity hide this execution hanging", async () => {
    const store = MissionStore.open(JsonlEventStore.inMemory());
    const { mission, task } = missionWithTask(store);
    // Someone else in this process is parked behind the gateway for a minute.
    const other = new AbortController();
    const parked = sharedAdmissionController().noteCallerWaitAndSleep(
      { retryAfterMs: 60_000, source: "body", retryable: true, reason: "queue_timeout" },
      { signal: other.signal },
    );
    try {
      assert.ok(sharedAdmissionController().status().waiting > 0);
      const broker = new ExecutionBroker({
        store,
        inactivityTimeoutMs: WINDOW_MS,
        cancellationAckTimeoutMs: 200,
        backends: { agent: { runAgent: ({ signal }) => childWorker({ everyMs: 0, forMs: 30_000, signal }) } },
      });
      const started = Date.now();
      const handle = await broker.execute({
        taskId: task.task_id,
        missionId: mission.mission_id,
        kind: "agent",
        objective: task.objective,
      });
      const outcome = await handle.result();
      assert.equal(outcome.error, INACTIVITY_MARKER, "the hung worker is caught although another caller waits");
      assert.ok(Date.now() - started < 6 * WINDOW_MS);
    } finally {
      other.abort();
      await parked;
    }
  });

  it("keeps an execution alive while IT reports waiting for inference capacity", async () => {
    const store = MissionStore.open(JsonlEventStore.inMemory());
    const { mission, task } = missionWithTask(store);
    const broker = new ExecutionBroker({
      store,
      inactivityTimeoutMs: WINDOW_MS,
      backends: {
        agent: {
          runAgent: async ({ signal, onActivity }) => {
            onActivity?.({ kind: "state", summary: WAITING_FOR_INFERENCE_SUMMARY, meaningfulProgress: false });
            // A gateway hold far longer than the window, with no further signal.
            await new Promise((r) => setTimeout(r, WINDOW_MS + 1_000));
            onActivity?.({ kind: "state", summary: "Worker session started", meaningfulProgress: false });
            return childWorker({ everyMs: 40, forMs: 200, signal, ...(onActivity ? { onActivity } : {}) });
          },
        },
      },
    });
    const handle = await broker.execute({
      taskId: task.task_id,
      missionId: mission.mission_id,
      kind: "agent",
      objective: task.objective,
    });
    const outcome = await handle.result();
    assert.equal(outcome.exitStatus, "succeeded", outcome.summary);
  });

  it("still enforces an explicitly configured wall-clock limit", async () => {
    const store = MissionStore.open(JsonlEventStore.inMemory());
    const { mission, task } = missionWithTask(store);
    const broker = new ExecutionBroker({
      store,
      defaultTimeoutMs: 200,
      cancellationAckTimeoutMs: 200,
      inferenceWaiting: () => false,
      backends: {
        agent: {
          runAgent: ({ signal, onActivity }) => childWorker({ everyMs: 20, forMs: 30_000, signal, onActivity }),
        },
      },
    });
    const handle = await broker.execute({
      taskId: task.task_id,
      missionId: mission.mission_id,
      kind: "agent",
      objective: task.objective,
    });
    const outcome = await handle.result();
    assert.equal(outcome.error, "timeout", "opt-in limit fires even for an active worker");
    assert.match(outcome.summary ?? "", /configured wall-clock limit/);
  });
});

describe("no fixed mission deadlines: the scheduler", () => {
  it("resumes a hung worker instead of failing its task", async () => {
    const store = MissionStore.open(JsonlEventStore.inMemory());
    const { mission, task } = missionWithTask(store);
    let calls = 0;
    const backends: BrokerBackends = {
      agent: {
        runAgent: ({ signal, onActivity }) => {
          calls++;
          // Three runs hang; the third resume makes steady progress.
          return calls <= 3
            ? childWorker({ everyMs: 0, forMs: 30_000, signal })
            : childWorker({ everyMs: 30, forMs: 2 * WINDOW_MS, signal, onActivity });
        },
      },
    };
    const broker = new ExecutionBroker({
      store,
      backends,
      inactivityTimeoutMs: WINDOW_MS,
      cancellationAckTimeoutMs: 200,
      inferenceWaiting: () => false,
    });
    const scheduler = new MissionScheduler({ store, broker });
    await scheduler.runMission(mission.mission_id);
    assert.equal(calls, 4, "every one of the three resumes is honoured");
    assert.equal(store.getTask(task.task_id)?.status, "SUCCEEDED");
    const executions = store.listExecutions(mission.mission_id);
    assert.deepEqual(
      executions.map((execution) => execution.exit_status),
      [INACTIVITY_MARKER, INACTIVITY_MARKER, INACTIVITY_MARKER, "succeeded"],
    );
  });
});

/** A real-clock mission whose implementer first hits a gateway outage. */
function outageMission(opts: { outageMs: number; leaseMs: number }) {
  const store = MissionStore.open(JsonlEventStore.inMemory());
  // The outage starts at the first agent call, not at mission creation: planning and
  // setup time (seconds on a loaded host under coverage) must not eat the outage.
  let outageStartedAt: number | undefined;
  const down = () => outageStartedAt !== undefined && Date.now() - outageStartedAt < opts.outageMs;
  let agentCalls = 0;
  const ok = { executionId: "e", exitStatus: "succeeded" as const, summary: "ok", artifactRefs: [], usage: {} };
  const backends: BrokerBackends = {
    agent: {
      runAgent: async () => {
        agentCalls++;
        outageStartedAt ??= Date.now();
        return down()
          ? {
              ...ok,
              exitStatus: "failed" as const,
              summary: "capacity_unavailable",
              error: "transient:server_unavailable",
            }
          : ok;
      },
    },
    validation: {
      runValidation: async () => ({
        ...ok,
        validationEvidence: {
          command: "npm test",
          profile: "test",
          exitCode: 0,
          testSummary: { passed: 1 },
          noTargets: false,
          accessible: true,
          acceptanceResults: [],
        },
      }),
    },
    review: {
      runReview: async ({ acceptanceCriteria }) => ({
        ...ok,
        findings: [],
        reviewEvidence: {
          reviewerSessionId: "review-no-deadline",
          model: "test",
          provider: "test",
          verdict: "approve",
          independenceMode: "independent",
          findings: [],
          outputValid: true,
          accessible: true,
          acceptanceResults: (acceptanceCriteria ?? []).map((criterion) => ({
            acceptanceId: criterion.acceptanceId,
            status: "passed" as const,
            detail: "checked",
          })),
        },
      }),
    },
  };
  const orchestrator = new Orchestrator({
    store,
    backends,
    ownership: new MissionOwnership(store, { ownerId: "no-deadline-controller", leaseMs: opts.leaseMs }),
    git: {
      root: process.cwd(),
      headCommit: async () => "candidate-test-sha",
      captureDiff: async () => "diff --git a/src/health.ts b/src/health.ts",
      changedFiles: async () => ["src/health.ts"],
      loadCandidateLifecycleInventory: async () => ({ records: [], diagnostics: [] }),
      loadIntegrationRunInventory: async () => ({ records: [], diagnostics: [] }),
      loadPromotionLifecycleInventory: async () => ({ records: [], diagnostics: [] }),
      loadPendingBranchCleanupInventory: async () => ({ records: [], diagnostics: [] }),
    } as unknown as GitRepo,
    planner: async (mission) => [
      {
        kind: "agent" as const,
        role: "implementer",
        objective: "implement",
        mutates_repo: true,
        write_domains: ["src/**"],
        isolation: "none" as const,
        depends_on: [],
        priority: 0,
        execution_requirements: {},
        acceptance_ids: mission.acceptance_criteria.flatMap((criterion) =>
          criterion.acceptance_id ? [criterion.acceptance_id] : [],
        ),
        max_attempts: 3,
        failure_policy: "retry" as const,
      },
    ],
    resilience: { ...DEFAULT_GATEWAY_RESILIENCE, probe_interval_ms: 100, max_backoff_ms: 100, jitter_ms: 0 },
    probe: { probe: async () => ({ healthy: !down(), authoritative: true }) },
  });
  return { orchestrator, store, agentCalls: () => agentCalls };
}

describe("no fixed mission deadlines: controller ownership", () => {
  it("keeps the mission lease alive while the mission waits for the gateway", async () => {
    // The outage outlasts the mission lease several times over; nothing holds
    // a dispatch authority while the scheduler waits on the recovery probe.
    // The lease is long enough that a CI machine pausing for a second does not
    // expire it: with 300 ms, one short pause lost the mission.
    const h = outageMission({ outageMs: 10_000, leaseMs: 2_000 });
    const result = await h.orchestrator.orchestrate("Add a health endpoint", {
      repository: ".",
      baseRef: "abc",
      mutationRequested: true,
    });
    const tasks = h.store.listTasks(result.mission.mission_id);
    assert.equal(
      result.completed,
      true,
      JSON.stringify({ reasons: result.verdict.reasons, tasks: tasks.map((t) => [t.status, t.failure_reason]) }),
    );
    assert.ok(h.agentCalls() >= 2, "the implementer ran again after the outage");
  });
});

describe("no fixed mission deadlines: resuming a hung worker", () => {
  it("resumes from the hung execution's preserved work instead of starting over", async () => {
    const fx = await makeFixtureRepo();
    try {
      const git = (await GitRepo.open(fx.root))!;
      const store = MissionStore.open(JsonlEventStore.inMemory());
      const base = await git.headCommit();
      const mission = store.createMission({
        title: "resume",
        goal: "resume",
        user_request: "resume",
        repository: fx.root,
        base_ref: base,
        risk_profile: "low",
        workflow_class: "engineering_review",
      });
      store.bindWorkspaceManifest({
        manifestId: "WM-resume",
        missionId: mission.mission_id,
        generation: 1,
        authorizedRoots: [{ canonicalPath: fx.root, source: "existing_manifest", access: "write" }],
        repositories: [
          {
            repoId: "repo-resume",
            canonicalRoot: fx.root,
            baseRef: "main",
            baseSha: base,
            writableDomains: ["src/**"],
          },
        ],
        dependencyEdges: [],
        hash: "manifest-resume",
        createdAt: "2026-10-06T10:00:00.000Z",
      });
      for (const status of ["CLASSIFYING", "PLANNING", "READY", "EXECUTING"] as const) {
        store.transitionMission(mission.mission_id, status);
      }
      const task = store.createTask({
        mission_id: mission.mission_id,
        repo_id: "repo-resume",
        kind: "agent",
        role: "implementer",
        objective: "write the half-done module",
        mutates_repo: true,
        isolation: "worktree",
        write_domains: ["src/**"],
        deliverables: ["implementation"],
        checkpoint_policy: { activity_milestone: 100, before_deadline_ms: 1_000 },
        max_attempts: 1,
      });
      const seenOnResume: string[] = [];
      let calls = 0;
      const broker = new ExecutionBroker({
        store,
        git,
        checkpoints: new CheckpointManager({ store }),
        resolveRepository: async (repoId) => ({ repoId, root: fx.root, git }),
        // 400ms was not a budget, it was a coin flip: this case needs the abort-checkpoint-resume
        // round trip (real git worktree + checkpoint commits) to complete inside the window, and
        // on this machine that reliably takes longer than 400ms (fails 400 every run, passes 600).
        // 2000ms was ~3x that and still failed on the loaded CI hosts under coverage, so 6s. The neighbours keep their
        // WINDOW_MS (2.5s) on purpose — they assert wall-clock relationships (ran more than twice as
        // long as the window, caught within four windows), so their window IS the behaviour under
        // test. This one asserts `calls === 2` and resumed content, not timing.
        inactivityTimeoutMs: 6_000,
        cancellationAckTimeoutMs: 5_000,
        inferenceWaiting: () => false,
        backends: {
          agent: {
            runAgent: async ({ worktree, signal, onActivity }) => {
              calls++;
              const file = join(worktree!, "src", "half.js");
              if (calls === 1) {
                // Real work, then the worker hangs without a word.
                await writeFile(file, "export const half = 1;\n");
                onActivity?.({
                  kind: "tool",
                  phase: "completed",
                  toolName: "write",
                  summary: "",
                  meaningfulProgress: false,
                });
                await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
                return { executionId: "hung", exitStatus: "failed", summary: "aborted", artifactRefs: [], usage: {} };
              }
              seenOnResume.push(await readFile(file, "utf8").catch(() => "<missing>"));
              await writeFile(file, "export const half = 2;\n");
              return { executionId: "resumed", exitStatus: "succeeded", summary: "done", artifactRefs: [], usage: {} };
            },
          },
        },
      });
      await new MissionScheduler({ store, broker }).runMission(mission.mission_id);
      assert.equal(calls, 2);
      assert.deepEqual(seenOnResume, ["export const half = 1;\n"], "the resumed worker continues the preserved work");
      assert.equal(store.getTask(task.task_id)?.status, "SUCCEEDED");
    } finally {
      await fx.cleanup();
    }
  });
});
