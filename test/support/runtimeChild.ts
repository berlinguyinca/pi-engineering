/**
 * A real Pi Engineering session in a child process, for multi-process
 * concurrency, crash and recovery tests. No mocks: it opens the real
 * EngineeringRuntime against a real git repository with the state dir it is
 * given, and reports what it saw as one JSON line on stdout. The runtime no
 * longer writes missions, so the child appends to its own session stream
 * directly, as a session of an earlier version did.
 *
 *   node test/support/runtimeChild.ts <action> <cwd> [startAtEpochMs]
 *
 * Actions:
 *   open   open, create + fail one mission (a durable write), report, close
 *   hold   open, create one nonterminal mission, take custody + its lease,
 *          report, then idle until killed (SIGKILL tests)
 *   adopt  open and take over mission $PI_TEST_ADOPT_MISSION (custody + lease),
 *          report the acquired lease generation, close
 *   tear   like hold, but then start writing one more record and stop halfway
 *          through it (a writer killed mid-record)
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { OldMissions } from "../../src/missions/OldMissions.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { LeaseMissionCustody } from "../../src/runtime/isolation/MissionCustody.ts";
import { RuntimeSession } from "../../src/runtime/isolation/RuntimeSession.ts";
import { SessionEventStore } from "../../src/runtime/isolation/SessionEventStore.ts";
import { namespaceKey } from "../../src/runtime/isolation/orchestrationNamespace.ts";
import { CommandVerifier } from "../../src/verify/Verifier.ts";
import type { WorkerExecutor } from "../../src/workers/WorkerExecutor.ts";
import { OldMissionLog, oldMission } from "./oldMissions.ts";

const [action, cwd, startAt] = process.argv.slice(2);

const worker: WorkerExecutor = {
  async run(req) {
    return {
      result: {
        status: "completed",
        summary: `worker ${req.role} done`,
        claims: [],
        evidence_refs: [],
        new_hypotheses: [],
        proposed_tasks: [],
        details: {},
      },
      usage: null,
      toolCalls: 0,
    };
  },
};

async function waitUntil(epochMs: number): Promise<void> {
  const delay = epochMs - Date.now();
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
}

function report(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function main(): Promise<void> {
  // Never touch the developer's real ~/.local/state/pi-engineering.
  if (!process.env.PI_ENGINEERING_STATE_DIR) throw new Error("runtimeChild requires PI_ENGINEERING_STATE_DIR");
  if (!action || !cwd) throw new Error("usage: runtimeChild <open|hold|adopt|tear> <cwd> [startAt]");
  if (startAt) await waitUntil(Number(startAt));
  const openedAt = Date.now();
  const rt = await EngineeringRuntime.open({ cwd, worker, verifier: new CommandVerifier() });
  const binding = rt.runtimeBinding;
  if (!rt.missionStore || !binding?.eventsDir) throw new Error("mission history not opened");
  const own = RuntimeSession.current();
  const openHistory = () =>
    SessionEventStore.open({
      eventsDir: binding.eventsDir!,
      sessionId: own.sessionId,
      worktreeId: binding.identity.worktreeId,
    });
  const custody = new LeaseMissionCustody(
    () => own.registry()?.leases ?? null,
    namespaceKey(binding),
    () => own.leaseOwner(),
  );
  /**
   * Take custody of a mission, then record its next lease generation. Only the custodian writes, so catch up on what
   * the previous one recorded after the claim: `open` returns the store this process already read.
   */
  const acquire = async (missionId: string): Promise<number> => {
    const claim = await custody.claim(`mission:${missionId}`);
    if (!claim.ok) throw new Error(`mission ${missionId} is in the custody of another live session (${claim.holder})`);
    const history = openHistory();
    history.refresh();
    const generation = 1 + (OldMissions.fromEvents(history.all()).getLatestMissionLease(missionId)?.generation ?? 0);
    const log = new OldMissionLog();
    log.event("lease.acquired", {
      scope: "mission",
      lease: { missionId, ownerId: `session-${own.sessionId}`, generation, acquiredAt: new Date().toISOString() },
    });
    await history.appendAll(log.events);
    return generation;
  };
  if (action === "adopt") {
    const target = process.env.PI_TEST_ADOPT_MISSION ?? "";
    const generation = await acquire(target);
    const session = RuntimeSession.current();
    report({
      ok: true,
      action,
      pid: process.pid,
      sessionId: session.sessionId,
      missionId: target,
      adoptedGeneration: generation,
      heldLeases:
        session
          .registry()
          ?.leases.list({ sessionId: session.sessionId })
          .map((l) => l.resourceId) ?? [],
      reconciliation: session.lastReconciliation,
      health: session.health.state,
      healthReason: session.health.reason,
    });
    await custody.releaseAll();
    await rt.close();
    return;
  }
  const log = new OldMissionLog();
  const mission = oldMission(log, cwd, `child ${process.pid}`);
  if (action === "open") log.status(mission.mission_id, "FAILED");
  await openHistory().appendAll(log.events);
  // A holder takes real custody and records a lease, like a dispatching mission.
  if (action === "hold" || action === "tear") await acquire(mission.mission_id);
  if (action === "tear" && rt.runtimeBinding?.eventsDir) {
    const stream = join(rt.runtimeBinding.eventsDir, `${RuntimeSession.current().sessionId}.jsonl`);
    appendFileSync(stream, '{"event_id":"oevt-torn","timestamp":"2026-10-06T00:00:00.000Z","type":"mission.upd');
  }
  const session = RuntimeSession.current();
  const registry = session.registry();
  report({
    ok: true,
    action,
    pid: process.pid,
    sessionId: session.sessionId,
    missionId: mission.mission_id,
    worktreeId: rt.runtimeBinding?.identity.worktreeId ?? null,
    bindingKind: rt.runtimeBinding?.kind ?? null,
    eventsDir: rt.runtimeBinding?.eventsDir ?? null,
    visibleMissions: OldMissions.fromEvents(openHistory().all())
      .listMissions()
      .map((m) => m.mission_id),
    heldLeases: registry?.leases.list({ sessionId: session.sessionId }).map((lease) => lease.resourceId) ?? [],
    reconciliation: session.lastReconciliation,
    health: session.health.state,
    healthReason: session.health.reason,
    openMs: Date.now() - openedAt,
  });
  if (action === "hold" || action === "tear") {
    // Stay alive (as a live custodian) until the test kills us.
    setInterval(() => undefined, 60_000);
    return;
  }
  await rt.close();
}

main().catch((error: unknown) => {
  report({ ok: false, pid: process.pid, error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
