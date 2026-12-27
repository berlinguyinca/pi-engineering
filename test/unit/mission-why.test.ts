import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runMissionsCommand } from "../../src/missions/cli.ts";
import { buildVerifierStages, explainMission, formatMissionWhy, inheritedFailuresOf } from "../../src/missions/why.ts";
import { JsonlEventStore } from "../../src/platform/eventstore/jsonl.ts";
import { OldMissionLog, oldMission } from "../support/oldMissions.ts";

function seed(log: OldMissionLog, missionId = "MSN-why") {
  oldMission(log, ".", "why mission", { mission_id: missionId });
  return { missionId, task: log.task(missionId, "do the thing") };
}

describe("mission why", () => {
  it("names the custody/lease holder with session and pid", () => {
    const log = new OldMissionLog();
    const { missionId, task } = seed(log);
    log.failTask(
      task.task_id,
      "repository repo-1 is in the custody of another live session (session f4c3cd60 (pid 2893918))",
    );
    const why = explainMission(log.read(), missionId);
    assert.equal(why.blocking.taskId, task.task_id);
    assert.match(why.custody?.holder ?? "", /session f4c3cd60 \(pid 2893918\)/);
    assert.match(formatMissionWhy(why), /f4c3cd60/);
  });

  it("shows cooldown scope, remaining time and retry counters on a provider wait", () => {
    const log = new OldMissionLog();
    const { missionId, task } = seed(log);
    log.failTask(task.task_id, "HTTP 429 from https://llm.example:8081/v1");
    const now = Date.parse("2026-10-15T10:00:00Z");
    log.event("failure.classified", {
      classification: {
        classificationId: "FC-1",
        missionId,
        taskId: task.task_id,
        executionId: null,
        category: "PROVIDER_TRANSIENT",
        evidenceRefs: [],
        fingerprint: "fp",
        summary: "HTTP 429 from https://llm.example:8081/v1",
        classifiedAt: new Date(now).toISOString(),
      },
    });
    log.event("recovery.planned", {
      decision: {
        recoveryId: "RCV-1",
        missionId,
        classificationId: "FC-1",
        action: "PROBE_AND_BACKOFF",
        expectedMaterialChange: "observe a healthy provider probe",
        zeroToolWait: { retries: 3, cap: 5, failureClass: "connection error" },
        operatorGuidance: "Is the gateway down? Release the pin if so.",
        attempt: 2,
        maxAttempts: 6,
        deadline: null,
        nextActionAt: new Date(now + 90_000).toISOString(),
        status: "planned",
        decidedAt: new Date(now).toISOString(),
      },
    });
    const why = explainMission(log.read(), missionId, { now });
    assert.equal(why.cooldown?.scope, "PROVIDER_TRANSIENT");
    assert.equal(why.cooldown?.remainingMs, 90_000);
    assert.equal(why.cooldown?.nextActionAt, new Date(now + 90_000).toISOString());
    assert.deepEqual(
      [why.counters.probeAttempt, why.counters.probeMax, why.counters.zeroToolRetries, why.counters.zeroToolCap],
      [2, 6, 3, 5],
    );
    assert.equal(why.counters.zeroToolClass, "connection error");
    assert.ok(why.remedies.some((r) => r.startsWith("operator question: Is the gateway down")));
    assert.equal(why.modelErrors[0]?.endpoint, "llm.example:8081");
    assert.equal(why.modelErrors[0]?.counts["429"], 1);
    assert.match(formatMissionWhy(why), /1m30s remaining/);
  });

  it("names the stranded branch from a stop's preserved work", () => {
    const log = new OldMissionLog();
    const { missionId, task } = seed(log);
    log.failTask(task.task_id, "worker stopped");
    log.event("finding.created", {
      finding: {
        finding_id: "FND-1",
        status: "open",
        mission_id: missionId,
        task_id: task.task_id,
        severity: "blocking",
        category: "stranded_worker_work",
        file: null,
        line: null,
        summary: "Worker committed work that integration refused",
        evidence: "pi-eng/task-abc",
        recommended_action: "re-adopt",
      },
    });
    assert.deepEqual(explainMission(log.read(), missionId).stranded, ["pi-eng/task-abc"]);
  });

  it("reads inherited failures and verifier stage timings from evidence summaries", () => {
    const evidence = [
      {
        testSummary: {
          stages: [{ name: "test", durationMs: 1200, reused: true }, { name: "lint" }],
          inheritedFailures: ["test/a.test.ts"],
        },
      },
    ];
    assert.deepEqual(inheritedFailuresOf(evidence), ["test/a.test.ts"]);
    assert.deepEqual(buildVerifierStages(evidence), [
      { name: "test", durationMs: 1200, reused: true },
      { name: "lint", durationMs: null, reused: null },
    ]);
  });

  it("shows the persisted execution mode and reason", () => {
    const log = new OldMissionLog();
    const { missionId } = seed(log);
    log.event("mission.updated", {
      mission_id: missionId,
      patch: { execution_mode: { mode: "single", reason: "auto: question or trivial edit" } },
    });
    const why = explainMission(log.read(), missionId);
    assert.deepEqual(why.executionMode, { mode: "single", reason: "auto: question or trivial edit" });
    assert.match(formatMissionWhy(why), /Execution mode: single \(auto: question or trivial edit\)/);
  });

  it("adds up tokens and stream resumes per task", () => {
    const log = new OldMissionLog();
    const { missionId, task } = seed(log);
    log.execution(task, {
      model: "m1",
      status: "SUCCEEDED",
      usage: { input: 120, output: 30, streamResumes: 2 },
    });
    const [usage] = explainMission(log.read(), missionId).usage;
    assert.equal(usage?.promptTokens, 120);
    assert.equal(usage?.completionTokens, 30);
    assert.equal(usage?.streamResumes, 2);
    assert.equal(usage?.thinking, "off");
    assert.equal(usage?.role, "implementer");
    assert.equal(usage?.model, "m1");
  });

  it("works while another process holds the store lock (read-only replay)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "why-locked-"));
    try {
      const file = join(dir, "orchestration.jsonl");
      const writer = await JsonlEventStore.open(file);
      const log = new OldMissionLog();
      const { missionId } = seed(log);
      await writer.appendAll(log.events);
      let text = "";
      const code = await runMissionsCommand(["why", "--store", dir, missionId], {
        write: (t) => {
          text += t;
        },
        error: () => undefined,
        env: { ...process.env, PI_ENGINEERING_STATE_DIR: dir },
      });
      assert.equal(code, 0);
      assert.match(text, /Mission MSN-why/);
      writer.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prints a stable CLI report from a real store file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "why-cli-"));
    try {
      const backend = await JsonlEventStore.open(join(dir, "orchestration.jsonl"));
      const log = new OldMissionLog();
      const { missionId, task } = seed(log);
      log.failTask(task.task_id, "boom");
      await backend.appendAll(log.events);
      backend.close();
      let text = "";
      const code = await runMissionsCommand(["why", "--store", dir, missionId], {
        write: (t) => {
          text += t;
        },
        error: () => undefined,
        env: { ...process.env, PI_ENGINEERING_STATE_DIR: dir },
      });
      assert.equal(code, 0);
      let jsonText = "";
      await runMissionsCommand(["why", "--store", dir, "--json", missionId], {
        write: (t) => {
          jsonText += t;
        },
        error: () => undefined,
        env: { ...process.env, PI_ENGINEERING_STATE_DIR: dir },
      });
      const parsed = JSON.parse(jsonText) as { missionId: string; blocking: { reason: string }; remedies: string[] };
      assert.equal(parsed.missionId, missionId);
      assert.equal(parsed.blocking.reason, "boom");
      assert.deepEqual(parsed.remedies, ["missions can only be read now; start the work again with /engineer <goal>"]);
      const normalized = text.replace(/TSK-\w+/g, "TSK-x");
      assert.equal(
        normalized,
        [
          "Mission MSN-why [NEW] why mission",
          "Blocking task: TSK-x [FAILED] do the thing",
          "Failure: unclassified - boom",
          "Retries: probe 0/0, zero-tool 0/0",
          "Execution mode: not recorded",
          "Usage:",
          "  TSK-x implementer prompt=0 completion=0 attempts=0 resumes=0 thinking=off wall=0s (queued 0s, admitted 0s, inference 0s, tools 0s, verifier 0s)",
          "Remedy:",
          "  missions can only be read now; start the work again with /engineer <goal>",
          "",
        ].join("\n"),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
