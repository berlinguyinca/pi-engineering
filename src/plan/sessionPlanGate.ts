/**
 * The optional `plan_review:` gate for plans run in a session: `/execute` and planner/worker runs.
 *
 * Without a `plan_review:` block nothing is read or recorded beyond the YAML layers. With one, workers start only after
 * the policy lets the exact plan through, and the revision and decision are on the Ledger before they do. A plan that
 * was approved once is not asked for again; a changed plan is.
 */
import type { TaskKind as LedgerTaskKind, Task } from "../core/types.ts";
import type { PlanTaskInput } from "../core/workTypes.ts";
import type { Ledger } from "../ledger/Ledger.ts";
import type { TaskContract } from "../plannerWorker/types.ts";
import { LedgerPlanStore } from "./ledgerPlanStore.ts";
import { type PlanGateResult, gatePlanBeforeWorkers } from "./planReview.ts";
import { type PlanReviewSettings, loadPlanReviewSettings } from "./planReviewConfig.ts";

const READ_ONLY_KINDS: readonly LedgerTaskKind[] = ["investigation", "review"];

function planTask(fields: {
  id: string;
  objective: string;
  dependsOn: string[];
  writeDomains: string[];
  mutates: boolean;
  acceptance?: string[];
  details: Record<string, unknown>;
}): PlanTaskInput {
  return {
    task_id: fields.id,
    kind: "agent",
    role: fields.mutates ? "implementer" : "investigator",
    objective: fields.objective,
    depends_on: fields.dependsOn,
    priority: 0,
    mutates_repo: fields.mutates,
    // No declared scope means the task may write anywhere, and the reviewer must see that.
    write_domains: fields.mutates ? (fields.writeDomains.length ? fields.writeDomains : ["**"]) : [],
    isolation: fields.mutates ? "worktree" : "none",
    execution_requirements: fields.details,
    max_attempts: 1,
    failure_policy: "retry",
    ...(fields.acceptance ? { acceptance_ids: fields.acceptance } : {}),
  };
}

/** Only what the planner decided, never progress, so a continued plan keeps its digest. */
export function ledgerPlanTasks(tasks: readonly Task[]): PlanTaskInput[] {
  return tasks.map((task) =>
    planTask({
      id: task.id,
      objective: task.title,
      dependsOn: task.depends_on,
      writeDomains: task.scope_paths,
      mutates: !READ_ONLY_KINDS.includes(task.kind),
      details: { kind: task.kind, risk: task.risk },
    }),
  );
}

export function contractPlanTasks(contracts: readonly TaskContract[]): PlanTaskInput[] {
  return contracts.map((contract) =>
    planTask({
      id: contract.task_id,
      objective: contract.objective,
      dependsOn: contract.depends_on,
      writeDomains: contract.scope.allowed,
      mutates: true,
      acceptance: contract.acceptance,
      details: {
        risk: contract.risk,
        forbidden: contract.scope.forbidden,
        verification: contract.verification,
        constraints: contract.constraints,
        decisions: contract.decisions,
      },
    }),
  );
}

export interface SessionPlanGateInput {
  ledger: Ledger;
  repoRoot: string;
  /** The plan's work item, or the planner/worker run. */
  planId: string;
  goal: string;
  tasks: PlanTaskInput[];
  agentDir?: string;
  /** Test seam; the default reads the `plan_review:` YAML layers. */
  settings?: PlanReviewSettings | null;
}

/** Null when the plan may run; otherwise why it may not. */
export async function planReviewBlocker(input: SessionPlanGateInput): Promise<string | null> {
  const settings =
    input.settings === undefined
      ? await loadPlanReviewSettings(input.repoRoot, input.agentDir ? { agentDir: input.agentDir } : {})
      : input.settings;
  if (!settings) return null;
  const store = LedgerPlanStore.over(input.ledger);
  const result: PlanGateResult = await gatePlanBeforeWorkers({
    missionId: input.planId,
    goal: input.goal,
    plan: async () => input.tasks,
    current: input.tasks,
    ledger: store,
    adapter: settings.adapter,
    policy: settings.policy,
    maxRevisions: settings.maxRevisions,
  });
  // The decision must be on disk before any worker starts.
  await store.flush();
  if (result.status === "proceed") return null;
  const asked = store
    .listPlanDecisions(input.planId)
    .filter((decision) => decision.planDigest === result.planDigest)
    .at(-1)?.annotations;
  return [
    `plan review: ${result.reason}`,
    ...(asked?.length ? [`Requested changes: ${asked.join("; ")}`] : []),
    ...settings.configNotes,
  ].join("\n");
}
