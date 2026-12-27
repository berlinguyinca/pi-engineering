/**
 * Old missions stay readable. The recorded history is one a real mission left: it failed a task, was stopped, resumed
 * and completed. `expected.json` is what the mission engine itself derived from it, before the engine was removed.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { OldMissions } from "../../src/missions/OldMissions.ts";
import { listMissions } from "../../src/missions/inventory.ts";
import { explainMission, formatMissionWhy } from "../../src/missions/why.ts";
import type { StoredEvent } from "../../src/platform/eventstore/backend.ts";
import { projectLegacyMissions } from "../../src/work/legacyMissionAdapter.ts";
import { OldMissionLog, oldMission } from "../support/oldMissions.ts";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/old-missions/${name}`, import.meta.url), "utf8");
const history = (): StoredEvent[] =>
  fixture("orchestration.jsonl")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as StoredEvent);

test("a recorded mission reads exactly as the engine reported it", () => {
  const old = OldMissions.fromEvents(history());
  const [mission] = old.listMissions();
  assert.ok(mission);
  const graph = projectLegacyMissions(old);
  assert.deepEqual(
    {
      why: formatMissionWhy(explainMission(old, mission.mission_id, { now: Date.parse("2027-01-01T00:00:00Z") })),
      list: listMissions(old, { includeTerminal: true }),
      tasks: graph.tasks.map((task) => [task.id, task.state, task.raw_status, task.run_ids.length]),
      runs: graph.runs.map((run) => [run.id, run.task_id, run.health, run.outcome, run.model]),
    },
    JSON.parse(fixture("expected.json")),
  );
});

test("reading changes no recorded event", () => {
  const events = history();
  const before = JSON.stringify(events);
  OldMissions.fromEvents(events);
  assert.equal(JSON.stringify(events), before);
});

test("unknown and incomplete events are skipped", () => {
  const log = new OldMissionLog();
  log.event("mission.created", {});
  log.event("task.completed", { task_id: "TSK-unknown", status: "SUCCEEDED" });
  log.event("execution.completed", { execution_id: "EXE-unknown", status: "SUCCEEDED" });
  log.event("something.newer", { mission: { mission_id: "MSN-x" } });
  oldMission(log, "/repo", "kept");
  assert.deepEqual(
    log
      .read()
      .listMissions()
      .map((mission) => mission.title),
    ["kept"],
  );
});

test("a repository lease is held until it expires, the mission's last lease is remembered", () => {
  const log = new OldMissionLog();
  const { mission_id: missionId } = oldMission(log, "/repo", "leased");
  const lease = { missionId, ownerId: "session-1", generation: 1, acquiredAt: "2026-10-01T00:00:00.000Z" };
  log.event("lease.acquired", { scope: "mission", lease });
  log.event("lease.acquired", { scope: "repository", lease: { ...lease, repoId: "repo-1" } });
  assert.equal(log.read().listRepositoryLeases(missionId).length, 1);
  log.event("lease.expired", { scope: "repository", lease: { ...lease, repoId: "repo-1" } });
  log.event("lease.expired", { scope: "mission", lease });
  assert.equal(log.read().listRepositoryLeases(missionId).length, 0);
  assert.equal(log.read().getLatestMissionLease(missionId)?.ownerId, "session-1");
});
