/**
 * Nightly dogfood record (issue #226): one real `/engineer` run per goal, summarised from its report and the ledger.
 * `scripts/dogfood-real-mission.ts` writes the document and `roadmap check` reads it. The document kind and its field
 * names are from when the runs were missions; they stay so that committed records keep counting.
 */
import type { Ledger } from "../ledger/Ledger.ts";
import type { EngineerReport } from "../runtime/EngineeringRuntime.ts";

export interface DogfoodMissionSummary {
  goal: string;
  /** The work item of the run. */
  missionId: string;
  /** `COMPLETE` when the change was promoted, else the outcome of the run. */
  status: string;
  candidateSha: string | null;
  wallMs: number;
  /** Worker runs: one model session each. */
  calls: number;
  /** In-process chat HTTP attempts, including retries. Excludes subprocesses and preflight. */
  chatRequests?: number;
  inputTokens: number;
  outputTokens: number;
  model: string | null;
}

export interface DogfoodMissionRecord {
  kind: "dogfood_mission";
  /** Main SHA the run was pinned to. */
  sha: string;
  missions: DogfoodMissionSummary[];
  ranAt: string;
}

export function summariseRun(
  ledger: Ledger,
  report: EngineerReport,
  meta: { goal: string; wallMs: number; candidateSha: string | null; fallbackModel?: string | null },
): DogfoodMissionSummary {
  const models = new Map<string, number>();
  for (const event of ledger.events(report.work_item.id)) {
    if (event.type !== "agent.completed" || !event.actor.model) continue;
    models.set(event.actor.model, (models.get(event.actor.model) ?? 0) + 1);
  }
  return {
    goal: meta.goal,
    missionId: report.work_item.id,
    status: report.outcome === "promoted" ? "COMPLETE" : report.outcome.toUpperCase(),
    candidateSha: meta.candidateSha,
    wallMs: meta.wallMs,
    calls: Object.values(report.telemetry.workers).reduce((sum, n) => sum + n, 0),
    inputTokens: report.telemetry.inputTokens,
    outputTokens: report.telemetry.outputTokens,
    model: [...models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? meta.fallbackModel ?? null,
  };
}

/** A run that threw or timed out. Recorded, because a record holding only the runs before it would count as a pass. */
export function abortedRun(goal: string, wallMs: number, model: string | null): DogfoodMissionSummary {
  return {
    goal,
    missionId: "",
    status: "ABORTED",
    candidateSha: null,
    wallMs,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    model,
  };
}

/** Why a run did not end in a promotion, for the operator. */
export function explainRun(report: EngineerReport): string {
  return [
    `${report.work_item.id} ended ${report.outcome} after ${report.rounds} round(s)`,
    report.paused_reason,
    report.verification && !report.verification.passed
      ? `verification failed at ${report.verification.failedStage ?? "an unknown stage"}`
      : undefined,
    report.review_summary ? `review: ${report.review_summary}` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildDogfoodRecord(sha: string, missions: DogfoodMissionSummary[], ranAt: Date): DogfoodMissionRecord {
  return { kind: "dogfood_mission", sha, missions, ranAt: ranAt.toISOString() };
}

/** True only when there is at least one run and every one reached COMPLETE. */
export function allComplete(record: DogfoodMissionRecord): boolean {
  return record.missions.length > 0 && record.missions.every((m) => m.status === "COMPLETE");
}
