import { mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai/compat";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ArtifactStore } from "../artifacts/ArtifactStore.ts";
import { BlackholeManager, type BlackholeManagerOptions } from "../blackhole/BlackholeManager.ts";
import type { RoleRouterAdapter } from "../capability/adapter.ts";
import type { ModelCapabilityRegistry } from "../capability/registry.ts";
import { ContextBroker } from "../context/ContextBroker.ts";
import { newRunId } from "../core/ids.ts";
import type {
  Actor,
  Candidate,
  EventMeta,
  RiskLevel,
  Task,
  TaskKind,
  Telemetry,
  WorkItem,
  WorkItemStatus,
  WorkerRole,
} from "../core/types.ts";
import { ROLE_BUDGETS } from "../core/types.ts";
import type { PlanTaskInput } from "../core/workTypes.ts";
import { GitRepo } from "../git/GitRepo.ts";
import { LedgerGithubStore } from "../github/ledgerStore.ts";
import { MissionCapacityScheduler } from "../inference/missionCapacityScheduler.ts";
import { Ledger } from "../ledger/Ledger.ts";
import { claimAuthorityGeneration } from "../ledger/authority.ts";
import { DEFAULT_POLICY, loadExecutionConfig } from "../lifecycle/policy.ts";
import { acceptsCustomTools, selectOmpWorker } from "../omp/selectWorker.ts";
import { MissionStore } from "../orchestration/missionStore.ts";
import { MissionObservability } from "../orchestration/observability/MissionObservability.ts";
import type { MissionAttention } from "../orchestration/observability/attention.ts";
import { ledgerPlanTasks, planReviewBlocker } from "../plan/sessionPlanGate.ts";
import { tasksConflict, topoSort } from "../plan/taskDag.ts";
import { redactSecrets } from "../platform/redact.ts";
import { ResourceRegistry } from "../resources/ResourceRegistry.ts";
import { Scheduler } from "../sched/Scheduler.ts";
import { emitTelemetry } from "../telemetry/sink.ts";
import { buildCoreTools, hasRecordedEvidence } from "../tools/coreTools.ts";
import { CommandVerifier, type VerificationProvider, type VerifyOutcome } from "../verify/Verifier.ts";
import { completionBlockers } from "../verify/completionChecks.ts";
import { TestQuarantine } from "../verify/testQuarantine.ts";
import { LedgerWorkProjection } from "../work/ledgerProjection.ts";
import { TaskLineageProjector } from "../work/taskLineage.ts";
import { ledgerTaskRefs } from "../work/taskRefs.ts";
import { type WorkOutage, workOutage } from "../work/workOutage.ts";
import { PiWorkerExecutor } from "../workers/PiWorkerExecutor.ts";
import type { WorkerExecutor, WorkerRequest, WorkerRun } from "../workers/WorkerExecutor.ts";
import { WAITING_FOR_INFERENCE_SUMMARY } from "../workers/activity.ts";
import { RepositoryRegistry } from "../workspace/repositoryRegistry.ts";
import { type SteeringReceiver, createSteeringReceiver } from "./herdr/SteeringReceiver.ts";
import { type ExternalBridge, startExternalBridge } from "./herdr/externalAgent.ts";
import {
  type ForkRuntime,
  type WorkScopeFacts,
  createForkRuntime,
  downstreamPrNodes,
  missionForkSources,
  withFallbackForkSources,
  workForkSources,
} from "./herdr/forkWiring.ts";
import type { LineageEmitter } from "./herdr/lineage.ts";
import type { MissionCustody } from "./isolation/MissionCustody.ts";
import { type RuntimeBinding, resolveRuntimeBinding, sessionBindingInfo } from "./isolation/RuntimeBinding.ts";
import { RuntimeSession } from "./isolation/RuntimeSession.ts";
import { resolveWorktreeIdentity } from "./isolation/WorktreeIdentity.ts";
import {
  type OrchestrationNamespace,
  namespaceKey,
  openOrchestrationNamespace,
} from "./isolation/orchestrationNamespace.ts";
import { isReloadShutdown } from "./isolation/reloadCustody.ts";
import { resolveStateRoot, worktreeRuntimeDir } from "./isolation/stateDir.ts";
import { LedgerTransitions } from "./ledgerTransitions.ts";
import { type ModelRef, QUOTA_EXHAUSTED, nextQuotaFallback, ranOutOfQuota } from "./quotaSwitch.ts";

/** Plans this process is running, by ledger file and plan id: two runtimes in one session share its cross-process claim. */
const plansRunningHere = new Set<string>();

export interface EngineerReport {
  work_item: WorkItem;
  risk: RiskLevel;
  incumbent_candidate: Candidate | null;
  scout_summary: string | null;
  review_summary: string | null;
  challenge_summary: string | null;
  verification: VerifyOutcome | null;
  evidence_ids: string[];
  rounds: number;
  /** `paused`: the model or gateway was unavailable. The work was not judged and can be run again. */
  outcome: "promoted" | "failed" | "blocked" | "stopped" | "paused";
  /** Why the run paused, when it did. */
  paused_reason?: string;
  /** Why the last candidate was verified and reviewed but still not merged. */
  refused_reason?: string;
  /** Aggregate context/autonomy telemetry for the run (spec §41). */
  telemetry: Telemetry;
}

/** Read-only tool allowlist (scout/reviewer/challenger). */
const READ_ONLY_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "ledger_read",
  "artifact_read",
  "repo_search",
  "symbol",
  "tests_for",
];
/** Implementation tool allowlist. */
const IMPLEMENT_TOOLS = [...READ_ONLY_TOOLS, "bash", "edit", "write"];
/**
 * Roles that may hydrate from SHARED durable memory. Independent reviewer and
 * clean-room challenger are deliberately excluded (INV-007): they must not
 * inherit prior candidate memory. Implementer/scout/planner may reuse promoted
 * project knowledge (constraints, decisions, root causes).
 */
const HYDRATION_ROLES: readonly string[] = ["scout", "planner", "implementer"];

/** A planner's machine-readable task spec (spec §19.2). */
interface PlannerTaskSpec {
  title: string;
  kind: TaskKind;
  risk: RiskLevel;
  depends_on: number[];
  scope_paths: string[];
}

function isPlannerTaskSpec(v: unknown): v is PlannerTaskSpec {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.title === "string" &&
    typeof o.kind === "string" &&
    (o.kind === "implementation" || o.kind === "investigation" || o.kind === "test" || o.kind === "review") &&
    (o.risk === "low" || o.risk === "medium" || o.risk === "high" || o.risk === "critical") &&
    (o.depends_on === undefined || Array.isArray(o.depends_on)) &&
    (o.scope_paths === undefined || Array.isArray(o.scope_paths))
  );
}

function classifyRisk(goal: string): RiskLevel {
  if (/typo|spelling|doc\b|comment|readme|label|rename\s+variable|format/i.test(goal)) return "low";
  if (/data\s+loss|payment|security|critical|auth|schema|breaking/i.test(goal)) return "critical";
  if (/migrat|concurr|race|api\s+compat/i.test(goal)) return "high";
  return "medium";
}

/** Compact diff block for prior-attempt feedback (kept out of the main prompt). */
function diffBlock(diff: string | null): string {
  return diff ? `Prior diff:\n${diff.slice(0, 4000)}` : "Prior diff: none";
}

/** Deterministic tournament winner-selection strategies. */
export type TournamentStrategy = "findings" | "changes" | "stable";

/** Locale-independent string compare (deterministic across ICU collations). */
function idCompare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Compare two tournament survivors under the chosen deterministic strategy. */
export function selectionCompare(a: TournamentEntry, b: TournamentEntry, strategy: TournamentStrategy): number {
  // A candidate that ran real checks outranks one with no verification targets
  // (zero evidence), whatever the strategy.
  if (a.outcome.noTargets !== b.outcome.noTargets) return a.outcome.noTargets ? 1 : -1;
  const fa = a.candidate.changed_files?.length ?? 0;
  const fb = b.candidate.changed_files?.length ?? 0;
  switch (strategy) {
    case "stable":
      return idCompare(a.candidate.id, b.candidate.id);
    case "changes":
      if (fa !== fb) return fa - fb;
      if (a.findings.length !== b.findings.length) return a.findings.length - b.findings.length;
      return idCompare(a.candidate.id, b.candidate.id);
    default:
      // "findings" (default): fewest material findings, then fewest files.
      if (a.findings.length !== b.findings.length) return a.findings.length - b.findings.length;
      if (fa !== fb) return fa - fb;
      return idCompare(a.candidate.id, b.candidate.id);
  }
}

/** The challenger may only reorder finalists that are comparable: a real-check lead is never displaced by a no-targets runner-up. */
export function challengerMayDisplace(lead: TournamentEntry, runner: TournamentEntry): boolean {
  return lead.outcome.noTargets === runner.outcome.noTargets;
}

/** Registry id of the worktree + branch pair a candidate owns. */
/** State directories whose ResourceRegistry this process already reconciled. */
const reconciledStateDirs = new Set<string>();

function candidateResourceId(branch: string): string {
  return `candidate-worktree:${branch}`;
}

function materialFindings(ledger: Ledger, candidateId: string | null): string[] {
  return ledger
    .listEntities("finding")
    .filter((f) => f.status === "open" && f.candidate_id === candidateId)
    .filter((f) => f.severity === "high" || f.severity === "medium" || f.severity === "critical")
    .map((f) => `${f.id}: ${f.claim}`);
}

/** Compact finding block fed back into the next implementer prompt (bounded). */
function findingsBlock(findings: string[]): string {
  const joined = findings.join("\n");
  return joined.length > 8000 ? `${joined.slice(0, 8000)}\n… [truncated]` : joined;
}

/** One tournament entrant and its independent assessment. */
export interface TournamentEntry {
  candidate: Candidate;
  outcome: VerifyOutcome;
  findings: string[];
  /** True only when an independent review COMPLETED for this candidate. */
  reviewCompleted: boolean;
  winner: boolean;
}

export interface PlanReport {
  plan_work_item: WorkItem;
  tasks: Task[];
  summary: string | null;
  outcome: "planned" | "failed" | "blocked";
  telemetry: Telemetry;
}

export interface DagReport {
  plan_work_item: WorkItem;
  tasks: Task[];
  /** Tasks in dependency (topological) order. */
  order: Task[];
  /** `paused`: the model or gateway was unavailable; run the plan again to continue. */
  outcome: "completed" | "partial" | "failed" | "blocked" | "paused";
  summary: string | null;
  telemetry: Telemetry;
}

export interface TournamentReport {
  work_item: WorkItem;
  risk: RiskLevel;
  n_candidates: number;
  entries: TournamentEntry[];
  incumbent_candidate: Candidate | null;
  evidence_ids: string[];
  outcome: "promoted" | "failed" | "blocked";
  /** Why the winner was verified and reviewed but still not merged. */
  refused_reason?: string;
  telemetry: Telemetry;
}

/** Worker roles that map onto a reportable pipeline phase. */
const PHASE_FOR_ROLE: Partial<Record<WorkerRole, RuntimePhaseEvent["phase"]>> = {
  scout: "scout",
  implementer: "implement",
  reviewer: "review",
};

/**
 * Pipeline progress, for status surfaces (the footer today, the panel later).
 *
 * Emitted best-effort and synchronously: a listener is an observer, never a
 * participant, so a throwing or slow one must not affect an engineering run.
 */
/**
 * Opened orchestration namespaces by key, so multiple runtimes over one
 * worktree in this process share one session writer, mission store, and
 * custody set.
 */
const openedOrchestrationStores = new Map<string, OrchestrationNamespace>();
/** Live mission state owners shared by sequential runtimes for one work dir. */
const openedMissionStores = new Map<string, MissionStore>();
const openedMissionObservability = new Map<string, MissionObservability>();
const openedOrchestrationStoreReferences = new Map<string, number>();
/** Concurrent same-repository initialization is single-flight. */
const openingRuntimes = new Map<string, Promise<EngineeringRuntime>>();

export interface RuntimePhaseEvent {
  workItemId: string;
  phase: "scout" | "implement" | "verify" | "review" | "settled";
  /** The work item's goal, for a human-readable label. */
  goal?: string;
  /** Model that produced this phase, known only once a worker has run. */
  model?: string;
  /**
   * Token/cost usage for this phase, when a worker reported it.
   *
   * Per-model spend is not persisted anywhere — WorkerUsage is folded into the
   * runtime's aggregate telemetry and lost per model — so this event is the
   * source the panel accumulates from.
   */
  usage?: { input: number; output: number; cost: number };
}

/** Bounded, display-safe mission state for persistent footer/panel surfaces. */
export interface RuntimeMissionActivityEvent {
  /** UI observation time; never evidence of worker activity. */
  observedAt?: string;
  waitingReason?: string;
  waitingSince?: string;
  lastOutputAt?: string;
  workersDetail?: Array<{
    workerId: string;
    taskId?: string;
    model?: string;
    route?: string;
    node?: string;
    currentActivity?: string;
    currentActivityStartedAt?: string;
    startedAt?: string;
    lastHeartbeatAt?: string;
    lastMeaningfulProgressAt?: string;
    lastOutputAt?: string;
    lastOutputPreview?: string;
    status?: string;
    health?: string;
  }>;
  recentActivity?: Array<{ timestamp: string; summary: string; workerId?: string }>;
  missionId: string;
  title: string;
  phase: string;
  state: string;
  health: string;
  approximatePercent: number;
  acceptanceCoverage: { completed: number; total: number; approximatePercent: number };
  workflowProgress: { completed: number; total: number; approximatePercent: number };
  summary: string;
  activeWorkers: number;
  waitingWorkers: number;
  failedWorkers: number;
  lastHeartbeatAt?: string;
  lastMeaningfulProgressAt: string | null;
  action: string;
  reason: string;
  recovery: { attempt: number; maxAttempts: number };
  nextAction: string;
  nextActionAt: string | null;
  owner: string | null;
  repository: string | null;
  task: string | null;
  preservedWork: string[];
  /** Set while the operator has paused the mission (Esc); automatic repair is off. */
  operatorPausedAt?: string | null;
  /** The mission's operator model pin ("provider/id"), when it has one. */
  operatorModelPin?: string | null;
  /**
   * Why this mission deserves attention, with the fact that says so. Derived
   * from observability facts, never from model narration; absent when there is
   * nothing to say, so a surface can fall back to plain state ordering.
   */
  attention?: MissionAttention | null;
}

export interface EngineeringRuntimeOptions {
  cwd: string;
  /**
   * Optional lineage emitter (T02): mission executions, handoffs and verified
   * checkpoints are reported as typed lineage events. Absent (the default) Pi
   * emits nothing and behaves exactly as before.
   */
  lineage?: LineageEmitter;
  worker?: WorkerExecutor;
  /**
   * Optional distinct worker for the independent review + clean-room challenger
   * roles (spec §12.2, §19.3). Defaults to `worker`. Providing a different
   * model/worker here mitigates the single-model anchoring failure mode where
   * an implementer and reviewer share the same bias. This is OPTIONAL: the core
   * must not REQUIRE multiple models (project constraint) and falls back to the
   * single worker when omitted.
   */
  reviewerWorker?: WorkerExecutor;
  verifier?: VerificationProvider;
  model?: Model<any>;
  agentDir?: string;
  /** T12: inject a steering receiver (tests); undefined = decide from the global YAML and the configured control plane. */
  steeringReceiver?: SteeringReceiver | null;
  /**
   * Use this instead of a router built from the agent dir's policy and
   * discovered models. Hosts and tests that must not depend on the operator's
   * installed providers supply their own.
   */
  roleRouter?: Pick<RoleRouterAdapter, "route">;
  /**
   * Concise operator-facing inference status lines (fault-tolerance spec
   * §26): "model X penalized · falling back to Y", "waiting for inference
   * capacity · 45s", … One short line per event, never a stack trace. The
   * resilient runtime is armed with it in open() once the capability pool
   * exists (spec §23 production arming).
   */
  inferenceStatus?: (line: string) => void;
  /** Override the durable state directory (default: <repoRoot>/.pi-eng). */
  workDir?: string;
  /**
   * Autonomous-stop gate (spec §14.5, roadmap spec §13). When the roadmap is
   * complete, `engineer()` refuses to invent new work. Returns true when the
   * roadmap is complete (new autonomous work must stop). Optional: omitted
   * means the gate is open (no autonomous stop).
   */
  roadmapComplete?: () => Promise<boolean>;
  /**
   * Optional Blackhole session-memory integration. When provided, each worker
   * session gets an isolated per-session memory store, background memory
   * workers can run, and promotion emits ledger events. Omitted or disabled
   * leaves the runtime behaving exactly as before (backward compatible).
   * The ledger is supplied by the runtime itself at open time.
   */
  blackhole?: Omit<BlackholeManagerOptions, "ledger">;
  /**
   * Optional progress hook for status surfaces. Best-effort: exceptions from a
   * listener are swallowed so status rendering can never fail a run.
   */
  onPhase?: (event: RuntimePhaseEvent) => void;
}

/**
 * Make a runtime state directory invisible to git with a self-ignoring
 * `.gitignore` (`*`), unless one is already there.
 *
 * `.pi-eng/` lives inside the checkout it serves. Untracked and unignored, it
 * is swept up by `git stash -u`, `git clean -fd` and `git add -A`, which
 * workers routinely run in-place. A stash round-trip deletes the directory and
 * recreates it with umask-default modes and new inodes, after which the
 * ArtifactStore (correctly) refuses to open it and every later runtime open for
 * that checkout fails. Ignoring the directory keeps git's hands off it.
 */
async function ensureStateDirIgnored(dir: string): Promise<void> {
  try {
    await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/**
 * The Engineering Runtime facade. Owns the ledger, artifact store, context
 * broker, git provider, verifier, and worker executor for one repository, and
 * exposes the vertical-slice workflows: scout, implement, verify, review,
 * challenge, and the adaptive `engineer` pipeline.
 */
export class EngineeringRuntime {
  ledger: Ledger;
  /** Guarded Ledger status transitions (completion policy, expected_revision, authority_generation); assigned by open(). */
  transitions: LedgerTransitions;
  /** Ledger task -> Herdr lineage; absent without a lineage emitter. */
  taskLineage?: TaskLineageProjector;
  /**
   * Owned-resource journal for candidate worktrees and branches (issue #143).
   * Rooted in the runtime state dir; assigned by open().
   */
  resourceRegistry: ResourceRegistry;
  /** Stall quarantine for this runtime's verification, persisted under the state dir (issue #260). */
  testQuarantine: TestQuarantine;
  artifacts: ArtifactStore;
  broker: ContextBroker | null;
  git: GitRepo | null;
  readonly cwd: string;
  workDir: string;
  readonly worker: WorkerExecutor;
  readonly reviewerWorker: WorkerExecutor | null;
  readonly verifier: VerificationProvider;
  readonly telemetry: Telemetry;
  readonly roadmapComplete: (() => Promise<boolean>) | null;
  blackhole: BlackholeManager | null;
  /** Orchestration mission store (spec 00 §3) — durable, restart-recoverable. */
  missionStore: MissionStore | null;
  /** T12: outbound-only steering poller; null unless enabled in the global YAML with a control plane configured. */
  steeringReceiver: SteeringReceiver | null = null;
  forkRuntime: ForkRuntime | null = null;
  externalBridge: ExternalBridge | null = null;
  /**
   * Mission observability service (spec 00 §observability): weighted-DAG
   * progress, health/stall/loop detection, structured events, projection. Lives
   * BESIDE the controller; the controller remains authoritative. Additive.
   */
  missionObservability: MissionObservability | null;
  /** Repository bindings authorized for orchestration missions in this runtime. */
  repositoryRegistry: RepositoryRegistry;
  /** Semantic tools whose repository services are selected from execution cwd. */
  coreTools: ReturnType<typeof buildCoreTools>;
  private readonly onPhase: ((event: RuntimePhaseEvent) => void) | null;
  /** Work item whose phases are currently being reported (status surfaces only). */
  /** `execution.stale_after_ms` for work-run liveness; undefined = projection default. */
  private livenessStaleMs: number | undefined;
  private currentWorkItemId = "";
  private currentPhaseGoal = "";
  /** In-process key of the orchestration namespace this runtime shares. */
  private orchestrationPath: string | null = null;
  /** Where this runtime's orchestration namespace lives (worktree / override / fallback). */
  runtimeBinding: RuntimeBinding | null = null;
  private closed = false;
  private openReferences = 1;
  /** Work items whose latest worker run ended in an outage. */
  private readonly outages = new Map<string, WorkOutage>();
  private githubStore: LedgerGithubStore | undefined;
  /** Which live session may run a plan. Null when no orchestration namespace could be opened. */
  private planCustody: MissionCustody | null = null;
  private readonly agentDir: string | undefined;
  /** Writes its inventory in the background, so `close()` waits for it. */
  private capabilityRegistry: ModelCapabilityRegistry | null = null;
  /**
   * Serializes git mutations that touch the shared main repo (worktree create,
   * promotion merge). Parallel DAG execution (M13) runs independent tasks'
   * worker sessions concurrently but routes every repo-mutating git operation
   * through this lock so concurrent tasks never race the shared index (the
   * index.lock race that previously forced the DAG to be sequential).
   */
  private gitLock: Promise<unknown> = Promise.resolve();

  private withGitLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.gitLock.then(fn);
    this.gitLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Notify status surfaces of pipeline progress. Never throws into the run. */
  private emitPhase(event: RuntimePhaseEvent): void {
    if (!this.onPhase) return;
    try {
      this.onPhase(event);
    } catch {
      // A status listener is an observer, never a participant.
    }
  }

  private constructor(opts: EngineeringRuntimeOptions) {
    this.cwd = opts.cwd;
    this.agentDir = opts.agentDir;
    this.workDir = opts.workDir ?? "";
    this.worker = opts.worker ?? new PiWorkerExecutor({ model: opts.model, agentDir: opts.agentDir });
    this.reviewerWorker = opts.reviewerWorker ?? null;
    this.verifier = opts.verifier ?? new CommandVerifier();
    this.roadmapComplete = opts.roadmapComplete ?? null;
    this.onPhase = opts.onPhase ?? null;
    this.blackhole = null;
    this.telemetry = {
      workers: {},
      toolCalls: 0,
      verifyStages: 0,
      evidence: 0,
      blockedOrFailedWorkers: 0,
      inputTokens: 0,
      outputTokens: 0,
      contextTokens: 0,
      turns: 0,
    };
    // Assigned by open().
    this.ledger = undefined as unknown as Ledger;
    this.transitions = undefined as unknown as LedgerTransitions;
    this.resourceRegistry = undefined as unknown as ResourceRegistry;
    this.testQuarantine = undefined as unknown as TestQuarantine;
    this.artifacts = undefined as unknown as ArtifactStore;
    this.broker = null;
    this.git = null;
    this.missionStore = null;
    this.missionObservability = null;
    this.repositoryRegistry = new RepositoryRegistry();
    this.coreTools = [];
  }

  static async open(options: EngineeringRuntimeOptions): Promise<EngineeringRuntime> {
    // Opt-in OMP worker (PI_ENGINEERING_OMP_WORKER=1 plus the adapter flag). Unset: opts is untouched.
    const omp = options.worker
      ? undefined
      : await selectOmpWorker(() => new PiWorkerExecutor({ model: options.model, agentDir: options.agentDir }));
    const opts = omp ? { ...options, worker: omp.executor } : options;
    const git = await GitRepo.open(opts.cwd);
    const repoRoot = git ? git.root : opts.cwd;
    const workDir = opts.workDir ?? join(repoRoot, ".pi-eng");
    // Orchestration state is namespaced by git WORKTREE identity (common dir +
    // worktree root), never by launch directory or repository name, and every
    // session writes its own stream, so concurrent sessions never contend.
    const session = RuntimeSession.current();
    const identity = await resolveWorktreeIdentity(repoRoot);
    const binding = resolveRuntimeBinding({ identity, workDir, sessionId: session.sessionId });
    const openKey = `${resolve(repoRoot)}\0${resolve(workDir)}\0${namespaceKey(binding)}`;
    const existing = openingRuntimes.get(openKey);
    if (existing) {
      const runtime = await existing;
      runtime.retainOpenReference();
      return runtime;
    }
    const opening = EngineeringRuntime.openResolved(opts, git, repoRoot, workDir, binding, session);
    openingRuntimes.set(openKey, opening);
    try {
      return await opening;
    } finally {
      // Only initialization is shared. A later open must rebuild dynamic
      // profile/credential-dependent services while reusing live mission state.
      if (openingRuntimes.get(openKey) === opening) openingRuntimes.delete(openKey);
    }
  }

  private static async openResolved(
    opts: EngineeringRuntimeOptions,
    git: GitRepo | null,
    repoRoot: string,
    workDir: string,
    binding: RuntimeBinding,
    session: RuntimeSession,
  ): Promise<EngineeringRuntime> {
    await mkdir(workDir, { recursive: true });
    await ensureStateDirIgnored(workDir);
    const ledger = await Ledger.create(join(workDir, "ledger.jsonl"));
    const artifactsDir = join(workDir, "artifacts");
    const artifacts = await ArtifactStore.create(artifactsDir, {
      // Audit trail for the one identity field that is allowed to move: the
      // device stamp. The store has already proven inode + ownership + domain
      // token continuity, so this is informational — but an operator (and a
      // support report) should be able to see that the mount generation changed
      // under a long-lived store rather than wonder why the record moved.
      afterLockDomainRestamped: (info) => {
        console.warn(
          `[pi-engineering] Artifact lock domain moved to a new mount generation (device ${info.from} -> ${info.to}, ` +
            `inode ${info.inode} and domain token unchanged); re-stamped ${join(artifactsDir, ".artifact-lock-domain.json")}.`,
        );
      },
    });
    const broker = await ContextBroker.open(repoRoot);
    const rt = new EngineeringRuntime(opts);
    rt.ledger = ledger;
    rt.livenessStaleMs = (await loadExecutionConfig(repoRoot, opts.agentDir)).stale_after_ms;
    rt.transitions = new LedgerTransitions({
      ledger,
      authorityGeneration: await claimAuthorityGeneration(
        join(workDir, "ledger.jsonl"),
        ledger.highestAuthorityGeneration(),
      ),
      strictCompletion: (await loadExecutionConfig(repoRoot, opts.agentDir)).strict_completion,
      staleAfterMs: rt.livenessStaleMs,
    });
    if (opts.lineage)
      rt.taskLineage = new TaskLineageProjector(
        new LedgerWorkProjection(ledger, {
          staleAfterMs: rt.livenessStaleMs,
          snapshotFile: join(workDir, "work-projection.snapshot.json"),
        }),
        opts.lineage,
        undefined,
        ledgerTaskRefs(ledger),
      );
    rt.resourceRegistry = new ResourceRegistry(workDir, hostname());
    rt.testQuarantine = new TestQuarantine(workDir);
    // Records this host left in `releasing` (a crash between beginRelease and
    // completeRelease) are finished or rolled back before any mission work.
    await rt.reconcileResources(workDir);
    rt.artifacts = artifacts;
    rt.broker = broker;
    rt.git = git;
    rt.workDir = workDir;
    // History of retired missions, merged from this worktree's event streams and
    // read-only, plus the custody that lets one live session run a plan. Runtimes
    // over the same namespace in this process share both. A legacy
    // `.pi-eng/orchestration.jsonl` is imported, never modified.
    const orchestrationPath = namespaceKey(binding);
    rt.runtimeBinding = binding;
    if (rt.worker instanceof PiWorkerExecutor && binding.kind !== "memory") {
      rt.worker.setTranscriptDir(worktreeRuntimeDir(resolveStateRoot(), binding.identity.worktreeId));
    }
    try {
      let namespace = openedOrchestrationStores.get(orchestrationPath);
      if (!namespace) {
        const registry = await session.ensureRegistered();
        namespace = await openOrchestrationNamespace({
          binding,
          sessionId: session.sessionId,
          registry,
          leases: () => RuntimeSession.current().registry()?.leases ?? null,
          leaseOwner: () => session.leaseOwner(),
        });
        openedOrchestrationStores.set(orchestrationPath, namespace);
      }
      const orchestrationBackend = namespace.backend;
      const custody = namespace.custody;
      rt.planCustody = custody;
      // An unbound session binds to the first worktree runtime it opens;
      // later moves are explicit rebinds driven by workspace activity.
      if (!session.binding) session.bindTo(sessionBindingInfo(binding));
      openedOrchestrationStoreReferences.set(
        orchestrationPath,
        (openedOrchestrationStoreReferences.get(orchestrationPath) ?? 0) + 1,
      );
      rt.orchestrationPath = orchestrationPath;
      rt.missionStore = openedMissionStores.get(orchestrationPath) ?? MissionStore.open(orchestrationBackend);
      openedMissionStores.set(orchestrationPath, rt.missionStore);
      // Register the workspace authority for every mission so the repository
      // binding of an old mission still resolves. A manifest whose bound worktree
      // has been reclaimed is logged and skipped, never fatal.
      for (const mission of rt.missionStore.listMissions()) {
        const manifest = rt.missionStore.getWorkspaceManifest(mission.mission_id);
        if (manifest) {
          try {
            await rt.repositoryRegistry.register(manifest);
          } catch (error) {
            console.warn(
              `[pi-engineering] Skipping workspace registration for ${mission.mission_id}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }
      // Progress and activity of old missions, replayed from the same event store.
      rt.missionObservability = openedMissionObservability.get(orchestrationPath) ?? null;
      if (!rt.missionObservability) {
        rt.missionObservability = MissionObservability.open({
          backend: orchestrationBackend,
          store: rt.missionStore,
        });
        openedMissionObservability.set(orchestrationPath, rt.missionObservability);
      }
      let routerAdapter: RoleRouterAdapter | Pick<RoleRouterAdapter, "route"> | undefined;
      try {
        const { createRoleRouter } = await import("../capability/adapter.ts");
        const sharedRuntime = rt.worker instanceof PiWorkerExecutor ? await rt.worker.getModelRuntime() : undefined;
        routerAdapter =
          opts.roleRouter ??
          (rt.worker instanceof PiWorkerExecutor
            ? await createRoleRouter({
                cwd: repoRoot,
                agentDir: opts.agentDir,
                modelRuntime: sharedRuntime,
                allowModelNetwork: false,
              })
            : undefined);
        rt.capabilityRegistry = (routerAdapter as Partial<RoleRouterAdapter> | undefined)?.registry ?? null;
      } catch {
        // No router: workers keep their construction-time model.
      }
      // Production arming (fault-tolerance spec §23): the capability pool
      // (registry + router) now exists, so arm the worker's resilient runtime
      // with capability-based fallback (RoleRouter + RequiredModelEnvelope),
      // the capacity check, and operator status lines. The install is
      // idempotent-but-updatable, so this re-arm updates the live runtime even
      // though the executor armed itself earlier.
      if (rt.worker instanceof PiWorkerExecutor) {
        const pool = routerAdapter as RoleRouterAdapter | undefined;
        if (pool?.registry && pool.router) {
          rt.worker.rearmResilience({
            capabilityRegistry: pool.registry,
            roleRouter: pool.router,
            inferenceScheduler: new MissionCapacityScheduler({
              registry: () => pool.registry,
            }),
            ...(opts.inferenceStatus ? { inferenceStatus: opts.inferenceStatus } : {}),
          });
        }
      }
      if (opts.blackhole) rt.blackhole = await BlackholeManager.open({ ...opts.blackhole, ledger: rt.ledger });
      // Bind the semantic tools (ledger_read, repo_search, ...) to THIS runtime so
      // worker sessions get the tools their prompts require and always address the
      // shared ledger/broker regardless of their cwd (a candidate worktree must not
      // open a separate empty ledger).
      const tools = buildCoreTools(async (cwd) => {
        const context = await rt.repositoryRegistry.resolve(cwd);
        return {
          ledger: rt.ledger,
          artifacts: rt.artifacts,
          broker: context?.contextBroker ?? rt.broker,
          currentWorkItemId: () => rt.ledger.listWorkItems().at(-1)?.id ?? null,
          actor: () => ({ type: "system" }),
          baseRef: async () => (context ? context.git.headCommit() : (rt.git?.headCommit() ?? "")),
          repoId: context?.repoId,
          repositoryRoot: context?.root,
        };
      });
      rt.coreTools = tools;
      if (acceptsCustomTools(rt.worker)) rt.worker.setCustomTools(tools);
      // A distinct reviewer worker also needs the shared-ledger tools bound.
      if (acceptsCustomTools(rt.reviewerWorker)) rt.reviewerWorker.setCustomTools(tools);
      rt.steeringReceiver = await EngineeringRuntime.startSteering(rt, opts);
      // Pi as an external coworker agent: only when `pi-engineering herdr join` stored a credential AND the global YAML
      // names a control plane. Otherwise null: no timer, no request.
      rt.externalBridge = await startExternalBridge({
        agentDir: opts.agentDir ?? getAgentDir(),
        stateDir: resolveStateRoot(),
        log: (message) => console.error(message),
      }).catch(() => null);
      return rt;
    } catch (error) {
      rt.steeringReceiver?.stop();
      rt.forkRuntime?.stop();
      rt.externalBridge?.stop();
      EngineeringRuntime.releaseOrchestrationReference(orchestrationPath);
      throw error;
    }
  }

  /**
   * Where Mission-less work lives: this session's checkout root and the branch it is on, read through GitRepo (the
   * same helpers every other git fact uses). Undefined on a detached HEAD or outside a repository, which the fork
   * wiring reports as an unresolvable origin rather than guessing a base.
   */
  private async sessionForkScope(): Promise<WorkScopeFacts | undefined> {
    const git = this.git;
    if (!git) return undefined;
    const branch = await git.currentBranch();
    return branch ? { repository: git.root, base_ref: branch } : undefined;
  }

  /**
   * T12. Start the steering poller only when the GLOBAL engineering YAML enables it and a Herdr control plane is
   * configured; otherwise nothing is constructed and no network call is ever made. It serves forks and promotion;
   * redirect and resume requests are refused, because only missions could take them.
   */
  private static async startSteering(
    rt: EngineeringRuntime,
    opts: EngineeringRuntimeOptions,
  ): Promise<SteeringReceiver | null> {
    const store = rt.missionStore;
    if (!store) return null;
    const ports: import("./herdr/steering.ts").SteeringPorts = {
      now: () => Date.now() / 1000,
      // Only missions could be redirected or resumed; they are read-only now.
      resolve: () => null,
      steerRunning: () => "not_running",
      resumeMission: async () => ({ changed: false }),
      log: (message) => console.error(message),
    };
    if (opts.steeringReceiver !== undefined) return opts.steeringReceiver;
    // T13: forks and promotion. Constructed only when the global YAML enables `forks:`; otherwise the port is absent
    // and a fork/promote request is acknowledged `unsupported`.
    rt.forkRuntime = await createForkRuntime({
      agentDir: opts.agentDir ?? getAgentDir(),
      stateDir: resolveStateRoot(),
      lineage: opts.lineage ?? null,
      log: (message) => console.error(message),
      sources: (() => {
        const host = {
          boundRoot: (repoId: string) => rt.repositoryRegistry.get(repoId).root,
          openRoot: async (path: string) => (await GitRepo.open(path))?.root ?? null,
          links: rt.githubRecords(),
          downstreamPrs: (taskId: string) =>
            downstreamPrNodes(
              {
                listTasks: () => [
                  ...store.listTasks(),
                  ...rt.ledger
                    .listWorkItems()
                    .flatMap((w) => rt.ledger.listTasks(w.id))
                    .map((t) => ({ task_id: t.id, depends_on: t.depends_on })),
                ],
                listGithubLinks: () => [...store.listGithubLinks(), ...rt.githubRecords().listGithubLinks()],
              },
              taskId,
            ),
          // A PR opened for Ledger-native work is recorded on its work item; a Mission task id is not one, so it is skipped.
          onPrLinked: async (taskId: string, pr: { host: string; owner: string; repo: string; number: number }) => {
            const wiId = rt.ledger.getWorkItem(taskId) ? taskId : rt.ledger.getTask(taskId)?.result_work_item_id;
            if (wiId) await rt.transitions.linkPullRequest(wiId, pr, rt.actor(newRunId()));
          },
        };
        // Mission-less work (Ledger work items and the sessions that ran them) forks and hands off too: the work read
        // model names the task, and the repository and base branch come from this session's own checkout.
        const projection = new LedgerWorkProjection(rt.ledger, {
          staleAfterMs: rt.livenessStaleMs,
          snapshotFile: join(rt.workDir, "work-projection.snapshot.json"),
        });
        return withFallbackForkSources(
          missionForkSources(store, host),
          workForkSources(
            () => projection.graph(),
            () => rt.sessionForkScope(),
            host,
          ),
        );
      })(),
    });
    if (rt.forkRuntime) ports.forks = rt.forkRuntime.port;
    const receiver = await createSteeringReceiver({
      agentDir: opts.agentDir ?? getAgentDir(),
      stateDir: resolveStateRoot(),
      ports,
    });
    receiver?.start();
    return receiver;
  }

  /**
   * The logical orchestration event stream of this runtime's namespace: every
   * session's stream (and imported legacy history) merged, with this session's
   * unflushed appends included once they land. Consumers must use this rather
   * than reading a particular JSONL file.
   */
  orchestrationEvents(): import("../platform/eventstore/backend.ts").StoredEvent[] {
    const namespace = this.orchestrationPath ? openedOrchestrationStores.get(this.orchestrationPath) : undefined;
    if (!namespace) return [];
    const backend = namespace.backend as typeof namespace.backend & { refresh?: () => unknown };
    backend.refresh?.();
    return backend.all();
  }

  /** The GitHub links, re-reviews and gate decisions recorded for this repository. */
  githubRecords(): LedgerGithubStore {
    this.githubStore ??= new LedgerGithubStore(this.ledger);
    return this.githubStore;
  }

  /** Release this runtime's share of its orchestration namespace. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    if (this.openReferences > 1) {
      this.openReferences--;
      if (this.orchestrationPath) EngineeringRuntime.releaseOrchestrationReference(this.orchestrationPath);
      return;
    }
    const path = this.orchestrationPath;
    this.steeringReceiver?.stop();
    this.forkRuntime?.stop();
    this.externalBridge?.stop();
    if (path) EngineeringRuntime.releaseOrchestrationReference(path);
    this.closed = true;
    this.missionObservability = null;
    this.missionStore = null;
    await this.capabilityRegistry?.flush();
  }

  private retainOpenReference(): void {
    if (this.closed || !this.orchestrationPath) throw new Error("cannot retain a closed EngineeringRuntime");
    this.openReferences++;
    openedOrchestrationStoreReferences.set(
      this.orchestrationPath,
      (openedOrchestrationStoreReferences.get(this.orchestrationPath) ?? 0) + 1,
    );
  }

  private static releaseOrchestrationReference(path: string): void {
    const references = (openedOrchestrationStoreReferences.get(path) ?? 1) - 1;
    if (references > 0) {
      openedOrchestrationStoreReferences.set(path, references);
      return;
    }
    openedOrchestrationStoreReferences.delete(path);
    openedMissionObservability.delete(path);
    openedMissionStores.delete(path);
    const namespace = openedOrchestrationStores.get(path);
    openedOrchestrationStores.delete(path);
    if (namespace) {
      // A reload stops this generation but not the session: custody stays
      // with the session, so no other live session can admit its missions in
      // the window before the next generation re-claims them.
      if (isReloadShutdown()) namespace.custody.retainForReload();
      else void namespace.custody.releaseAll().catch(() => undefined);
      namespace.backend.close();
    }
  }

  actor(runId: string, role?: WorkerRole): Actor {
    return { type: "system", run_id: runId, role };
  }

  // ------------------------------------------------------------- run a worker

  /**
   * Run lifecycle facts for the work read model. Best effort: the ledger is the
   * record, but a failed append must never fail or stall the engineering run.
   */
  private async recordAgentEvent(
    type: "agent.started" | "agent.completed" | "agent.failed" | "agent.heartbeat",
    workItemId: string,
    actor: Actor,
    payload: Record<string, unknown>,
    meta: EventMeta,
  ): Promise<void> {
    try {
      await this.ledger.emitEvent(type, workItemId, actor, payload, meta);
    } catch {
      // intentionally swallowed; see above
    }
  }

  /**
   * While a worker runs, append an `agent.heartbeat` to the Ledger every `execution.heartbeat_interval_ms`,
   * carrying the last meaningful-progress time the worker's own activity reported. Never fails the run: the
   * timer is unref'd, appends are best-effort, and a key per interval slot makes a repeat a no-op.
   * Returns the function that stops it.
   */
  private startRunHeartbeat(
    workItemId: string,
    actor: Actor,
    meta: EventMeta,
    state: { lastProgressAt: string; waiting: boolean },
  ): () => void {
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    void loadExecutionConfig(this.cwd)
      .then((cfg) => {
        const every = cfg.heartbeat_interval_ms ?? DEFAULT_POLICY.execution.heartbeat_interval_ms ?? 30_000;
        if (stopped) return;
        timer = setInterval(() => {
          void this.recordAgentEvent(
            "agent.heartbeat",
            workItemId,
            actor,
            { last_progress_at: state.lastProgressAt, ...(state.waiting ? { phase: "waiting" } : {}) },
            { ...meta, idempotency_key: `${meta.run_id}:hb:${Math.floor(Date.now() / every)}` },
          );
        }, every);
        timer.unref?.();
      })
      .catch(() => {});
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }

  /** Run the worker; when its provider quota is exhausted, run it again on the operator's next fallback model. */
  private async runOnQuotaFallbacks(
    executor: WorkerExecutor,
    req: WorkerRequest,
  ): Promise<{ run: WorkerRun; outage?: WorkOutage }> {
    const exhausted: string[] = [];
    let current = req;
    for (;;) {
      let reported = false;
      const run = await executor.run({
        ...current,
        onActivity: (event) => {
          if (event.inferenceFailure === "quota") reported = true;
          req.onActivity?.(event);
        },
      });
      if (!ranOutOfQuota(run, reported)) return { run };
      const used = current.modelOverride
        ? `${current.modelOverride.provider}/${current.modelOverride.id}`
        : run.usage?.model;
      if (used) exhausted.push(used);
      const next = await nextQuotaFallback({
        agentDir: this.agentDir ?? getAgentDir(),
        cwd: this.cwd,
        role: req.role,
        exhausted,
        registry: await this.registeredModels(executor),
      });
      if ("reason" in next) return { run, outage: { marker: QUOTA_EXHAUSTED, detail: next.reason } };
      emitTelemetry({
        level: "warning",
        text: `${req.role}: provider quota exhausted${used ? ` on ${used}` : ""}; continuing on ${next.model.provider}/${next.model.id}`,
      });
      current = {
        ...req,
        modelOverride: next.model,
        ...(req.role === "implementer"
          ? {
              task: `${req.task}\n\nAn earlier worker stopped because its provider quota ran out. Its changes may already be in this directory: check git status and git log first, and continue from there.`,
            }
          : {}),
      };
    }
  }

  private async registeredModels(executor: WorkerExecutor): Promise<ModelRef[] | null> {
    if (!(executor instanceof PiWorkerExecutor)) return null;
    try {
      const models = await (await executor.getModelRuntime()).getAvailable();
      return models.map((model) => ({ provider: model.provider, id: model.id }));
    } catch {
      return null;
    }
  }

  private async runWorker(
    role: WorkerRole,
    task: string,
    opts: {
      cwd: string;
      tools: string[];
      context?: string;
      wi: WorkItem;
      timeoutMs?: number;
      /** Override the worker (e.g. a distinct reviewer worker). Defaults to this.worker. */
      worker?: WorkerExecutor;
      /**
       * Blackhole session scope. Tournament candidates share a work item but
       * MUST have isolated working memory, so the memory identity keys on this
       * (the candidate id) rather than the work item id. Defaults to the work
       * item id (fine for non-tournament work).
       */
      sessionScope?: string;
    },
  ) {
    const runId = newRunId();
    const budget = ROLE_BUDGETS[role];
    const req: WorkerRequest = {
      role,
      task,
      tools: opts.tools,
      cwd: opts.cwd,
      context: opts.context,
      timeoutMs: opts.timeoutMs ?? 300_000,
      maxContextTokens: budget?.hardMaxTokens,
      runId,
      workItemId: opts.wi.id,
    };
    // Open an isolated per-session memory store for this worker when Blackhole
    // is enabled. The store is keyed by a STABLE session identity (project /
    // work item / role / worker), so memory persists across fix rounds of the
    // same candidate while concurrent candidates (distinct work item/worker),
    // reviewers, and challengers (distinct role) never share working memory.
    // Disabled ⇒ no store and no recall (backward compatible).
    const sessionScope = opts.sessionScope ?? opts.wi.id;
    const sessionStore = this.blackhole?.enabled
      ? this.blackhole.openSessionFor({
          project: this.cwd,
          workItem: opts.wi.id,
          role,
          workerId: sessionScope,
          runId: sessionScope,
          sessionId: sessionScope,
        })
      : null;
    // Realize in-session recall: prior memory from earlier runs of this same
    // (work item, role, worker) is recalled and appended to the worker context,
    // so repeated work is more context-efficient instead of recomputing from
    // scratch. Strict isolation still holds because each candidate/reviewer/
    // challenger has a disjoint session identity.
    let effectiveContext = opts.context;
    if (sessionStore) {
      const recalled = sessionStore.recall(20);
      if (recalled.length > 0) {
        const memoryBlock = `\n\n[blackhole session memory]\n${recalled
          .map((e) => `[${e.priority} ${e.kind}] ${e.text}`)
          .join("\n")}`;
        effectiveContext = (effectiveContext ?? "") + memoryBlock;
        req.context = effectiveContext;
      }
    }
    // Hydrate from SHARED durable memory (Hindsight / shared file): surface
    // evidence-promoted knowledge from OTHER workers/sessions so repeated or
    // parallel engineering work is not recomputed from scratch. This is the
    // cross-worker sharing read path. Provider failure degrades to nothing.
    //
    // INVARIANT: hydration is gated to non-independent roles. The independent
    // reviewer and the clean-room challenger MUST NOT inherit prior candidate
    // memory (INV-007), so they never read shared durable memory — otherwise
    // promoted candidate knowledge (promotedFrom = candidate id) would leak
    // into contexts whose prompts forbid prior reasoning.
    if (this.blackhole?.enabled && HYDRATION_ROLES.includes(role)) {
      const query = `${opts.wi.id} ${role} ${task.slice(0, 120)}`;
      const shared = await this.blackhole.hydrate(query, 10);
      if (shared.length > 0) {
        const block = `\n\n[hindsight durable memory]\n${shared
          .map((r) => `[promoted ${r.promotedAt}] ${r.text}`)
          .join("\n")}`;
        effectiveContext = (effectiveContext ?? "") + block;
        req.context = effectiveContext;
      }
    }
    const executor = opts.worker ?? this.worker;
    const runMeta = { task_id: opts.wi.id, session_id: sessionScope, run_id: runId };
    // Liveness: remember when the worker last made meaningful progress; the heartbeat reports it.
    const liveness = { lastProgressAt: new Date().toISOString(), waiting: false };
    const callerActivity = req.onActivity;
    req.onActivity = (event) => {
      if (event.meaningfulProgress) {
        liveness.lastProgressAt = new Date().toISOString();
        liveness.waiting = false;
      } else if (event.kind === "state" && event.summary === WAITING_FOR_INFERENCE_SUMMARY) {
        liveness.waiting = true;
      }
      callerActivity?.(event);
    };
    await this.recordAgentEvent(
      "agent.started",
      opts.wi.id,
      this.actor(runId, role),
      { role, task: task.slice(0, 200) },
      {
        ...runMeta,
        idempotency_key: `${runId}:started`,
      },
    );
    let run: WorkerRun;
    let quotaOutage: WorkOutage | undefined;
    const stopHeartbeat = this.startRunHeartbeat(opts.wi.id, this.actor(runId, role), runMeta, liveness);
    try {
      ({ run, outage: quotaOutage } = await this.runOnQuotaFallbacks(executor, req));
      stopHeartbeat();
    } catch (error) {
      stopHeartbeat();
      await this.recordAgentEvent(
        "agent.failed",
        opts.wi.id,
        this.actor(runId, role),
        { role, error: error instanceof Error ? error.message : String(error) },
        { ...runMeta, idempotency_key: `${runId}:ended` },
      );
      throw error;
    }
    const outage = quotaOutage ?? workOutage(run);
    if (outage) this.outages.set(opts.wi.id, outage);
    else this.outages.delete(opts.wi.id);
    await this.recordAgentEvent(
      run.result.status === "completed" ? "agent.completed" : "agent.failed",
      opts.wi.id,
      { ...this.actor(runId, role), model: run.usage?.model },
      {
        role,
        status: run.result.status,
        // Why a run failed, so the ledger says more than "failed" (e.g. error "tool-loop" + tool/count/last args).
        ...(run.result.status === "completed"
          ? {}
          : {
              ...(run.result.error ? { error: run.result.error } : {}),
              ...(run.result.details?.tool_loop ? { tool_loop: run.result.details.tool_loop } : {}),
            }),
      },
      { ...runMeta, idempotency_key: `${runId}:ended` },
    );
    // After a completed worker, record the outcome into the session store and
    // schedule a lower-priority background observer (P3) that never preempts
    // engineering work. Fire-and-forget so a memory-worker failure never fails
    // the engineering task.
    if (this.blackhole?.enabled && run.result.status === "completed" && sessionStore) {
      sessionStore.observe(run.result.summary, [runId], "P3");
      void this.blackhole
        .runMemoryWorker("observer", { project: this.cwd, workItem: opts.wi.id, role, workerId: opts.wi.id })
        .catch(() => {});
    }

    // Report the model that actually produced this phase. The executor picks
    // the model (router, fallback ladder), so it is knowable only after the
    // run — status surfaces show the session model until then.
    if (run.usage?.model && this.currentWorkItemId) {
      const phase = PHASE_FOR_ROLE[role];
      if (phase) {
        this.emitPhase({
          workItemId: this.currentWorkItemId,
          phase,
          goal: this.currentPhaseGoal || undefined,
          model: run.usage.model,
          usage: { input: run.usage.input ?? 0, output: run.usage.output ?? 0, cost: run.usage.cost },
        });
      }
    }

    // Accumulate context/autonomy telemetry.
    this.telemetry.workers[role] = (this.telemetry.workers[role] ?? 0) + 1;
    this.telemetry.toolCalls += run.toolCalls ?? 0;
    if (run.result.status !== "completed") this.telemetry.blockedOrFailedWorkers++;
    if (run.usage) {
      this.telemetry.inputTokens += run.usage.input ?? 0;
      this.telemetry.outputTokens += run.usage.output ?? 0;
      this.telemetry.contextTokens = Math.max(this.telemetry.contextTokens, run.usage.contextTokens);
      this.telemetry.turns += run.usage.turns;
    }

    // A captured observation can support a hypothesis without proving its
    // interpretation. Worker prose never auto-verifies a hypothesis (INV-006).
    for (const claim of run.result.claims) {
      const machine = await hasRecordedEvidence(claim.evidence, this);
      await this.ledger.recordEntity("hypothesis", claim.claim, "open", this.actor(runId, role), opts.wi.id, {
        evidence: machine ? [claim.evidence!] : [],
      });
    }
    for (const h of run.result.new_hypotheses) {
      await this.ledger.recordEntity("hypothesis", h, "open", this.actor(runId, role), opts.wi.id);
    }
    // Persist worker output as an artifact so large output stays out of context.
    const artifact = await this.artifacts.put(
      "workers",
      runId,
      JSON.stringify({ role, task, result: run.result }, null, 2),
      `${role} result: ${run.result.status} — ${run.result.summary.slice(0, 200)}`,
    );
    return { runId, run, artifactUri: artifact.uri };
  }

  // ------------------------------------------------------------------- scout

  async scout(
    wi: WorkItem,
    goal: string,
    contextText: string,
  ): Promise<{ summary: string; artifactUri: string; relevantFiles: string[] } | null> {
    if (!this.broker) return null;
    const task = `Investigate this repository and recommend the smallest relevant change surface for the goal:
"${goal}"
Report: relevant symbols/files, architecture constraints, testing implications, and any risks.
Also return the concrete files you think the implementer must touch as an array in details.relevant_files (paths relative to the repo root).
Use repo_search, symbol, ledger_read, and artifact_read. Do not edit files.`;
    const { run, artifactUri } = await this.runWorker("scout", task, {
      cwd: this.cwd,
      tools: READ_ONLY_TOOLS,
      context: contextText,
      wi,
      timeoutMs: 240_000,
    });
    const details = run.result.details as { relevant_files?: unknown };
    const relevantFiles = Array.isArray(details?.relevant_files)
      ? details.relevant_files.filter((f): f is string => typeof f === "string").slice(0, 10)
      : [];
    return { summary: run.result.summary, artifactUri, relevantFiles };
  }

  // ------------------------------------------------------------ implement

  /**
   * Parallel task-DAG wave computation (M13). Groups the dependency-ordered
   * tasks into waves of tasks that are (a) independent (no dependency edge)
   * and (b) write-scope-disjoint (no shared path), which may run concurrently.
   * Returns waves in dependency order.
   */
  private static computeParallelWaves(tasks: Task[]): Task[][] {
    const order = topoSort(tasks);
    const byId = new Map(order.map((t) => [t.id, t]));
    const waves: Task[][] = [];
    const waveOf = new Map<string, number>();
    for (const t of order) {
      let wave = 0;
      // This task must run after its dependencies' wave and after any
      // write-conflicting task in a later-or-equal wave.
      for (const dep of t.depends_on) {
        wave = Math.max(wave, (waveOf.get(dep) ?? -1) + 1);
      }
      for (let w = 0; w < waves.length; w++) {
        const conflict = waves[w]!.some((other) => tasksConflict(t, other));
        if (conflict) wave = Math.max(wave, w + 1);
      }
      if (wave >= waves.length) waves.length = wave + 1;
      const target = waves[wave] ?? [];
      target.push(t);
      waves[wave] = target;
      waveOf.set(t.id, wave);
    }
    return waves;
  }

  /**
   * Startup recovery for the ResourceRegistry (issue #258). Runs once per state
   * directory per process: a second runtime opened in this process cannot have
   * crashed, and re-running would roll back a release a live sibling runtime is
   * in the middle of. Every diagnostic becomes a ledger entry carrying the
   * resource id, action and reason. A failure to reconcile is a visible ledger
   * finding, never a failed open, and leaves the directory eligible for retry.
   */
  private async reconcileResources(workDir: string): Promise<void> {
    const key = resolve(workDir);
    if (reconciledStateDirs.has(key)) return;
    try {
      const diagnostics = await this.resourceRegistry.reconcile();
      reconciledStateDirs.add(key);
      for (const d of diagnostics) {
        await this.ledger
          .recordEntity(
            "finding",
            `resource ${d.id} ${d.action} at startup: ${d.reason}`,
            d.action === "quarantined" ? "open" : "resolved",
            this.actor(newRunId(), "reviewer"),
            null,
            { severity: d.action === "quarantined" ? "medium" : "low" },
          )
          .catch(() => {});
      }
    } catch (error) {
      await this.ledger
        .recordEntity(
          "finding",
          `resource registry reconcile failed at startup: ${error instanceof Error ? error.message : String(error)}`,
          "open",
          this.actor(newRunId(), "reviewer"),
          null,
          { severity: "medium" },
        )
        .catch(() => {});
    }
  }

  /**
   * Releases a candidate's worktree and branch through the ResourceRegistry
   * (issue #143). Only registry-owned resources are touched: a branch nobody
   * registered is left alone. A failed removal is never swallowed: the record is
   * kept `retained` with the reason, and a ledger finding makes it visible.
   */
  async releaseCandidate(candidate: Pick<Candidate, "id" | "branch">, wi: WorkItem): Promise<void> {
    if (!this.git || !candidate.branch) return;
    const id = candidateResourceId(candidate.branch);
    const owner = { missionId: wi.id, executionId: candidate.branch };
    let begun: Awaited<ReturnType<ResourceRegistry["beginRelease"]>>;
    try {
      begun = await this.resourceRegistry.beginRelease(id, owner, () => false);
    } catch (error) {
      await this.recordCleanupFinding(candidate, wi, id, error);
      return;
    }
    if (begun.status !== "ok" || begun.record.state === "released") return;
    try {
      // removeWorktree is non-destructive: plain `worktree remove`, and the branch is deleted
      // only when its tip is contained in another local branch/tag, else renamed to superseded/*.
      await this.git.removeWorktree({ path: begun.record.locator, branch: candidate.branch });
      await this.resourceRegistry.completeRelease(id);
    } catch (error) {
      await this.resourceRegistry
        .markRetained(id, error instanceof Error ? error.message : String(error))
        .catch(() => {});
      await this.recordCleanupFinding(candidate, wi, id, error);
    }
  }

  private async recordCleanupFinding(
    candidate: Pick<Candidate, "id" | "branch">,
    wi: WorkItem,
    resourceId: string,
    error: unknown,
  ): Promise<void> {
    const reason = error instanceof Error ? error.message : String(error);
    await this.ledger
      .recordEntity(
        "finding",
        `candidate cleanup failed for ${candidate.branch}: ${reason}; the worktree/branch stays registered as ${resourceId}`,
        "open",
        this.actor(newRunId(), "reviewer"),
        wi.id,
        { severity: "medium", candidateId: candidate.id },
      )
      .catch(() => {});
  }

  /** Why a verified, reviewed candidate may still not be merged. `ownDecisions` are the ones this runtime wrote. */
  private async completionBlockers(candidate: Candidate, ownDecisions: ReadonlySet<string>): Promise<string[]> {
    if (!this.git) return [];
    return completionBlockers({
      ledger: this.ledger,
      artifacts: this.artifacts,
      git: this.git,
      candidate,
      agentDir: this.agentDir,
      ignoreDecisions: ownDecisions,
    });
  }

  private async createCandidateWorktree(
    wi: WorkItem,
    parentId: string | null,
    actor: Actor,
  ): Promise<{ candidate: Candidate; worktreePath: string } | { candidate: Candidate; worktreePath: null }> {
    if (!this.git) {
      // Non-git fallback: implement directly in cwd (no isolation).
      const candidate = await this.ledger.createCandidate(
        wi.id,
        "",
        "working",
        null,
        "implementer",
        "run",
        parentId,
        actor,
      );
      return { candidate, worktreePath: null };
    }
    const baseCommit = await this.git.headCommit();
    // The branch name must be unique even under concurrent candidate creation
    // (parallel tournament legs), so a readable per-workitem sequence is
    // suffixed with a random token rather than relied on for uniqueness.
    const branch = `pi-eng-${candidateSeq(this.ledger, wi.id)}-${newRunId().slice(4).toLowerCase()}`;
    // Worktree creation is safe to run concurrently (each leg gets its own branch
    // + worktree); only the promotion merge into the shared main branch must be
    // serialized (see withGitLock around mergeBranch).
    // Ownership is recorded BEFORE the worktree and branch exist, so a crash
    // mid-creation never leaves something cleanup has to guess about.
    await this.resourceRegistry.register({
      id: candidateResourceId(branch),
      kind: "worktree",
      ownerMissionId: wi.id,
      ownerExecutionId: branch,
      locator: this.git.worktreePath(branch),
      lease: `session:${RuntimeSession.current().sessionId}`,
    });
    const wt = await this.git.createWorktree(baseCommit, branch);
    const runId = newRunId();
    const candidate = await this.ledger.createCandidate(
      wi.id,
      baseCommit,
      branch,
      wt.path,
      "implementer",
      runId,
      parentId,
      actor,
    );
    return { candidate, worktreePath: wt.path };
  }

  private async implementIn(
    wi: WorkItem,
    candidate: Candidate,
    worktreePath: string | null,
    task: string,
    contextText: string,
  ) {
    const cwd = worktreePath ?? this.cwd;
    const run = await this.runWorker("implementer", task, {
      cwd,
      tools: IMPLEMENT_TOOLS,
      context: contextText,
      wi,
      timeoutMs: 600_000,
      // Blackhole isolation: each candidate gets its own memory scope.
      sessionScope: candidate.id,
    });
    // Commit and capture diff (git only).
    if (this.git && worktreePath) {
      // Check the worktree's own status (the main repo may have untracked
      // .pi-eng/ state that must not be mistaken for implementer changes).
      const changed = await this.git.statusIn(worktreePath);
      if (changed.trim()) {
        await this.git.commitAll(worktreePath, `${wi.id}: implementation candidate`);
        const head = await this.git.headCommitIn(worktreePath);
        const diff = await this.git.captureDiff(candidate.base_commit, head);
        const files = await this.git.changedFiles(candidate.base_commit, head);
        const diffArtifact = await this.artifacts.put(
          "candidate",
          candidate.id,
          diff || "(no captured diff)",
          `${files.length} file(s) changed`,
        );
        await this.ledger.changeCandidate(
          candidate.id,
          { diff: diff || null, diff_artifact_uri: diffArtifact.uri, changed_files: files, head_commit: head },
          wi.id,
          this.actor(run.runId, "implementer"),
        );
        return { ...run, diff: diff || null, changedFiles: files, diffArtifactUri: diffArtifact.uri };
      }
    }
    return { ...run, diff: null, changedFiles: [], diffArtifactUri: null };
  }

  async verify(wi: WorkItem, candidate: Candidate, worktreePath: string | null) {
    const runCwd = worktreePath ?? this.cwd;
    // The verification PROFILE comes from the main working tree (the trusted
    // repo owner's config), NOT from the candidate worktree. Otherwise the
    // implementer worker could rewrite package.json in its own worktree (e.g.
    // set "test": "true") and neutralize the very gate that is supposed to
    // certify it (INV-003/005 integrity). Stages still RUN in the candidate
    // worktree so they exercise the candidate's actual code.
    // Risk labels alone are insufficient: confirm the actual changed paths
    // before selecting cheap checks. Code/config changes retain normal gates
    // unless the trusted project explicitly declares a quick profile.
    const explicitChecks = /\b(?:tests?|testing|verify|verification|checks?|suite|build|lint|typecheck)\b/i.test(
      wi.goal,
    );
    const explicitFull =
      explicitChecks &&
      /\b(?:full|all|complete|entire|whole)\b[\s\S]*\b(?:tests?|verification|checks?|suite)\b|\b(?:tests?|verification|checks?|suite)\b[\s\S]*\b(?:full|all|complete|entire|whole)\b|\b(?:test:(?:full|all)|verify\s+full)\b/i.test(
        wi.goal,
      );
    const changedFiles =
      wi.risk === "low" && !explicitChecks && this.git && worktreePath
        ? await this.git.changedFiles(candidate.base_commit, await this.git.headCommitIn(runCwd))
        : undefined;
    const profile = await this.verifier.detect(this.cwd, {
      ...(explicitFull ? { full: true } : {}),
      ...(changedFiles ? { risk: wi.risk, changedFiles, baseCommit: candidate.base_commit } : {}),
    });
    const outcome = await this.verifier.run(runCwd, profile, this.artifacts, { quarantine: this.testQuarantine });
    const actor = this.actor(newRunId(), "reviewer");
    this.telemetry.verifyStages += outcome.stages.length;
    const evidenceIds: string[] = [];
    // Bind this verification to the commit it ran against, and say which stages the profile required, so the
    // work read model can tell stale evidence and a skipped required gate from a pass.
    const headCommit =
      this.git && worktreePath ? await this.git.headCommitIn(runCwd).catch(() => undefined) : undefined;
    const requiredStages = profile.stages.filter((s) => s.required).map((s) => s.name);
    if (headCommit) {
      await this.ledger.changeCandidate(candidate.id, { head_commit: headCommit }, wi.id, actor).catch(() => {});
    }
    for (const ev of outcome.evidence) {
      this.telemetry.evidence++;
      if (headCommit) ev.summary = { ...ev.summary, head_commit: headCommit };
      ev.summary = { ...ev.summary, required_stages: requiredStages };
      const recorded = await this.ledger.recordEvidence(
        candidate.id,
        ev.type,
        ev.tool,
        ev.command,
        ev.exit_code,
        ev.status,
        ev.summary,
        ev.artifacts,
        ev.trust,
        wi.id,
        actor,
      );
      evidenceIds.push(recorded.id);
    }
    await this.ledger.changeCandidate(
      candidate.id,
      { status: outcome.passed ? "ELIGIBLE" : "VERIFYING" },
      wi.id,
      actor,
    );
    return { outcome, evidenceIds, profile };
  }

  // ----------------------------------------------------------------- review

  async review(
    wi: WorkItem,
    candidate: Candidate,
    requirement: string,
  ): Promise<{ summary: string; findingIds: string[]; completed: boolean }> {
    const diff = candidate.diff ?? "(no captured diff)";
    // The full candidate diff stays OUT of the prompt as a lazily-retrieved
    // artifact (artifact-backed large-output handling). Only a compact inline
    // preview plus the artifact URI enter the reviewer's context, so a large
    // diff no longer consumes the reviewer's hard token budget up front and the
    // reviewer reads the rest on demand via artifact_read (INV-001).
    let diffUri: string;
    try {
      diffUri = await this.ensureDiffArtifact(candidate);
    } catch (err) {
      // A failure to persist the diff artifact must not yield a clean review:
      // treat it as a review that could not complete so the candidate is never
      // promoted on an unreviewed basis (INV-007).
      const msg = err instanceof Error ? err.message : String(err);
      return {
        summary: `Could not persist candidate diff artifact for review: ${msg}`,
        findingIds: [],
        completed: false,
      };
    }
    const preview = diff.length > 2000 ? `${diff.slice(0, 2000)}\n… [truncated; full diff in artifact]` : diff;
    const files = candidate.changed_files?.length ? candidate.changed_files.slice(0, 30).join(", ") : "(unknown)";
    const task = `Independently review candidate ${candidate.id} for the work item:
"${wi.goal}"
Requirement: ${requirement}

Changed files: ${files}
Candidate diff (compact preview):
${preview}

To inspect the COMPLETE candidate diff, call artifact_read with uri "${diffUri}". If the result is truncated, keep calling artifact_read with the reported offset (e.g. offset=<n>) until you have read the full diff. Always read the full diff artifact before judging.

Report concrete findings. Return your findings EXACTLY as details.findings, an array of objects { severity, claim, evidence } where severity is one of info|low|medium|high|critical. If there are NO material issues, set details.findings to an EMPTY array. Do not put findings in the claims field. You are a reviewer; you do not approve the work, you report findings. Use artifact_read to inspect logs if referenced.`;
    const { run, runId } = await this.runWorker("reviewer", task, {
      cwd: this.cwd,
      tools: READ_ONLY_TOOLS,
      wi,
      timeoutMs: 240_000,
      worker: this.reviewerWorker ?? undefined,
      // Blackhole isolation: a reviewer's memory scope is the candidate under
      // review (distinct from the implementer's, and per-candidate).
      sessionScope: candidate.id,
    });
    // A completed worker is not necessarily a completed review. Validate the
    // entire role-specific payload before recording anything: dropping one
    // malformed finding could turn a reported defect into a clean approval.
    const details = run.result.details;
    const findings =
      details !== null && typeof details === "object" && !Array.isArray(details)
        ? (details as { findings?: unknown }).findings
        : undefined;
    const validFindings =
      Array.isArray(findings) &&
      findings.every(
        (f): f is { severity: "info" | "low" | "medium" | "high" | "critical"; claim: string; evidence: string } =>
          f !== null &&
          typeof f === "object" &&
          !Array.isArray(f) &&
          ["info", "low", "medium", "high", "critical"].includes(f.severity) &&
          typeof f.claim === "string" &&
          f.claim.trim().length > 0 &&
          typeof f.evidence === "string",
      );
    const completed = run.result.status === "completed" && validFindings;
    const findingIds: string[] = [];
    if (completed) {
      for (const f of findings) {
        const entity = await this.ledger.recordEntity(
          "finding",
          f.claim,
          "open",
          this.actor(runId, "reviewer"),
          wi.id,
          {
            severity: f.severity,
            evidence: f.evidence ? [f.evidence] : [],
            candidateId: candidate.id,
          },
        );
        findingIds.push(entity.id);
      }
    }
    for (const c of run.result.claims) {
      await this.ledger.recordEntity("hypothesis", c.claim, "open", this.actor(runId, "reviewer"), wi.id, {
        evidence: (await hasRecordedEvidence(c.evidence, this)) ? [c.evidence] : [],
      });
    }
    const summary =
      run.result.status === "completed" && !validFindings
        ? `Invalid review findings: expected details.findings with severity, nonempty claim, and evidence strings. ${run.result.summary}`
        : run.result.summary;
    return { summary, findingIds, completed };
  }

  /**
   * Ensure the candidate's full diff is stored as a lazily-readable artifact
   * and return its `artifact://` URI. Candidates produced by `implementIn`
   * already carry a `diff_artifact_uri`; this covers candidates reviewed
   * directly (e.g. `/review`) whose artifact may be missing or predate artifact
   * storage. The stored content is VERIFIED against the candidate's current
   * `diff` and re-written if stale, so the reviewer can never judge an artifact
   * that diverges from the preview (a `Ledger.changeCandidate` that updates only
   * `diff` would otherwise leave a stale artifact).
   */
  private async ensureDiffArtifact(candidate: Candidate): Promise<string> {
    const content = candidate.diff ?? "(no captured diff)";
    const uri = candidate.diff_artifact_uri;
    if (uri) {
      const meta = this.artifacts.getByUri(uri);
      const stored = meta ? await this.artifacts.readContentByUri(uri) : undefined;
      if (stored === content) return uri; // fresh
    }
    // Missing, stale, or content-verified-mismatched: (re)write the artifact.
    const meta = await this.artifacts.put("candidate", candidate.id, content, "candidate diff (lazy)");
    return meta.uri;
  }

  /**
   * Run an independent review, retrying with a FRESH reviewer session when the
   * review fails to complete (budget/timeout). Each retry is a brand-new
   * session, so the accumulated context that caused the earlier overflow is
   * discarded. Returns the last result (which may still be `completed: false`
   * if every attempt failed).
   */
  private async reviewWithRetry(
    wi: WorkItem,
    candidate: Candidate,
    requirement: string,
    retries = 2,
  ): Promise<{ summary: string; findingIds: string[]; completed: boolean }> {
    let result = await this.review(wi, candidate, requirement);
    for (let i = 0; i < retries && !result.completed && !this.outages.has(wi.id); i++) {
      result = await this.review(wi, candidate, requirement);
    }
    return result;
  }

  // -------------------------------------------------------------- challenge

  async challenge(
    wi: WorkItem,
    goal: string,
    contextText: string,
  ): Promise<{ summary: string; assessment: string } | null> {
    if (!this.broker) return null;
    const task = `You are a clean-room challenger. From the original requirement ONLY, derive an independent approach for:
"${goal}"
You must NOT inherit any prior candidate reasoning. Inspect the repository with repo_search/symbol to ground your approach. Propose your independent approach and call out any risks or alternative designs. Report your assessment.`;
    const { run } = await this.runWorker("clean-room-challenger", task, {
      cwd: this.cwd,
      tools: READ_ONLY_TOOLS,
      context: contextText,
      wi,
      timeoutMs: 240_000,
      worker: this.reviewerWorker ?? undefined,
    });
    const details = run.result.details as { assessment?: string };
    return { summary: run.result.summary, assessment: details?.assessment ?? run.result.summary };
  }

  /**
   * Clean-room challenger pass over the top two tournament finalists: an
   * independent session inspects both candidates' diffs (via artifact_read) and
   * picks the better approach. Returns the chosen winner candidate id, or null
   * if the challenger could not complete.
   */
  private async challengeFinalists(
    wi: WorkItem,
    goal: string,
    a: Candidate,
    b: Candidate,
  ): Promise<{ winnerCandidateId: string; summary: string } | null> {
    if (!this.broker) return null;
    const task = `You are a clean-room challenger. Two candidate implementations competed for the goal:
"${goal}"
Candidate A: ${a.id} (changed ${a.changed_files?.length ?? 0} file(s)).
Candidate B: ${b.id} (changed ${b.changed_files?.length ?? 0} file(s)).

Inspect BOTH candidates' diffs with artifact_read (uri "${a.diff_artifact_uri ?? "(no captured diff)"}" and "${b.diff_artifact_uri ?? "(no captured diff)"}"), then judge which approach is better for correctness, minimality, and maintainability. Do not inherit prior reviewer reasoning.

Return details.winner_candidate_id set to "${a.id}" or "${b.id}" for your pick.`;
    const { run } = await this.runWorker("clean-room-challenger", task, {
      cwd: this.cwd,
      tools: READ_ONLY_TOOLS,
      wi,
      timeoutMs: 240_000,
      worker: this.reviewerWorker ?? undefined,
    });
    if (run.result.status !== "completed") return null;
    const details = run.result.details as { winner_candidate_id?: string };
    const pick = details.winner_candidate_id;
    if (pick !== a.id && pick !== b.id) return null;
    return { winnerCandidateId: pick, summary: run.result.summary };
  }

  /**
   * One parallel leg of a candidate tournament: create an isolated worktree,
   * implement, verify, remove the worktree, and (for survivors) run the
   * independent review. Runs entirely within its own candidate scope so it is
   * safe to invoke concurrently via Promise.all (spec §12.1).
   */
  private async runTournamentCandidate(
    wi: WorkItem,
    goal: string,
    index: number,
    n: number,
    risk: RiskLevel,
    contextText: string,
    actor: Actor,
  ): Promise<{ entry: TournamentEntry; evidenceIds: string[] }> {
    let candidate: Candidate | null = null;
    let worktreePath: string | null = null;
    let branch: string | null = null;
    try {
      const cw = await this.createCandidateWorktree(wi, null, actor);
      candidate = cw.candidate;
      worktreePath = cw.worktreePath;
      branch = candidate.branch;
      const task = `Independently implement the goal in this repository (candidate ${index + 1} of ${n}, take your own approach):\n"${goal}"\nRisk level: ${risk}. Make the smallest coherent change. Use the provided context and repository tools. Run a quick targeted check before finishing.`;
      await this.implementIn(wi, candidate, worktreePath, task, contextText);
      const { outcome, evidenceIds } = await this.verify(wi, candidate, worktreePath);
      if (this.git && worktreePath) {
        await this.git
          .removeWorktree({ path: worktreePath, branch: candidate.branch }, { keepBranch: true })
          .catch(() => {});
      }

      if (!outcome.passed) {
        await this.ledger.rejectCandidate(
          candidate.id,
          wi.id,
          `verification failed: ${outcome.failedStage}`,
          this.actor(newRunId(), "reviewer"),
        );
        await this.releaseCandidate(candidate, wi);
        return {
          entry: { candidate, outcome, findings: [], reviewCompleted: false, winner: false },
          evidenceIds,
        };
      }

      // Independent review of each survivor (INV-007). A candidate whose review
      // failed to complete is recorded as having no completed review and is
      // ineligible to win, so a review infrastructure failure can never hand the
      // tournament to an unreviewed candidate.
      this.emitPhase({ workItemId: wi.id, phase: "review", goal });
      const rev = await this.reviewWithRetry(wi, candidate, goal);
      if (!rev.completed) {
        await this.ledger.recordEntity(
          "finding",
          `Independent review of ${candidate.id} failed to complete (context budget/timeout) after retries; candidate ineligible to win.`,
          "open",
          this.actor(newRunId(), "reviewer"),
          wi.id,
          { severity: "critical", candidateId: candidate.id },
        );
      }
      return {
        entry: {
          candidate,
          outcome,
          findings: materialFindings(this.ledger, candidate.id),
          reviewCompleted: rev.completed,
          winner: false,
        },
        evidenceIds,
      };
    } catch (err) {
      // PER-LEG ERROR ISOLATION: a throwing leg must never crash the whole
      // tournament, orphan sibling legs, or leak git state (INV-003/004). We
      // record the failure as a rejected candidate + a finding, clean up any
      // created branch/worktree, and return a failed entry so the caller can
      // continue with the surviving legs.
      const msg = err instanceof Error ? err.message : String(err);
      if (!candidate) {
        candidate = await this.ledger.createCandidate(
          wi.id,
          "",
          branch ?? `pi-eng-leg-${newRunId().slice(4).toLowerCase()}`,
          null,
          "implementer",
          newRunId(),
          null,
          actor,
        );
      }
      await this.ledger.rejectCandidate(candidate.id, wi.id, `candidate leg failed: ${msg}`, actor).catch(() => {});
      await this.releaseCandidate(candidate, wi);
      await this.ledger
        .recordEntity("finding", `tournament candidate leg failed: ${msg}`, "open", actor, wi.id, {
          severity: "critical",
          candidateId: candidate.id,
        })
        .catch(() => {});
      return {
        entry: {
          candidate,
          outcome: { passed: false, failedStage: "leg-error", stages: [], evidence: [], noTargets: false },
          findings: [],
          reviewCompleted: false,
          winner: false,
        },
        evidenceIds: [],
      };
    }
  }

  // --------------------------------------------------------------- engineer

  /**
   * Candidate tournament (spec §12): spawn several INDEPENDENT implementations
   * from the same base commit, verify + review each, then deterministically
   * select and promote a winner. Falls back to a single candidate if N is 1.
   * Deterministic and testable with FakeWorkerExecutor.
   */
  async tournament(
    goal: string,
    opts: {
      n?: number;
      strategy?: TournamentStrategy;
      challengeFinalists?: boolean;
      /**
       * Run the independent candidates concurrently (default false). Safe
       * because each candidate owns an isolated worktree and nothing is merged
       * into the main branch until the winner is selected. A single serial
       * worker gains little; a concurrency-capable worker / distinct reviewer
       * worker benefits. Defaults to sequential to keep behavior conservative.
       */
      parallel?: boolean;
    } = {},
  ): Promise<TournamentReport> {
    const n = Math.max(1, Math.min(opts.n ?? 3, 5));
    const strategy = opts.strategy ?? "findings";
    const challengeFinalists = opts.challengeFinalists ?? false;
    const parallel = opts.parallel ?? false;
    const risk = classifyRisk(goal);
    const actor = this.actor(newRunId(), "planner");
    const wi = await this.ledger.createWorkItem(goal, risk, [this.cwd], actor);

    if (this.roadmapComplete && (await this.roadmapComplete())) {
      await this.ledger.updateWorkItem(wi.id, { status: "BLOCKED" }, actor);
      return {
        work_item: wi,
        risk,
        n_candidates: n,
        entries: [],
        incumbent_candidate: null,
        evidence_ids: [],
        outcome: "blocked",
        telemetry: this.telemetry,
      };
    }

    if (!this.broker) {
      await this.ledger.updateWorkItem(wi.id, { status: "BLOCKED" }, actor);
      return {
        work_item: wi,
        risk,
        n_candidates: n,
        entries: [],
        incumbent_candidate: null,
        evidence_ids: [],
        outcome: "blocked",
        telemetry: this.telemetry,
      };
    }
    const contextText = await this.safeContext(goal, ROLE_BUDGETS.implementer.targetTokens, []);

    // Phase A: independent implementations (no parent lineage). Each candidate
    // runs in its own isolated worktree and merges nothing into the main branch
    // (only the winner is merged later), so candidates may be launched
    // CONCURRENTLY when requested. Ledger writes are serialized by the
    // EventStore so concurrent producers never corrupt the durable state.
    const entries: TournamentEntry[] = [];
    const evidenceIds: string[] = [];
    if (parallel) {
      const phaseAResults = await Promise.all(
        Array.from({ length: n }, (_, i) => this.runTournamentCandidate(wi, goal, i, n, risk, contextText, actor)),
      );
      for (const r of phaseAResults) {
        entries.push(r.entry);
        evidenceIds.push(...r.evidenceIds);
      }
    } else {
      for (let i = 0; i < n; i++) {
        const r = await this.runTournamentCandidate(wi, goal, i, n, risk, contextText, actor);
        entries.push(r.entry);
        evidenceIds.push(...r.evidenceIds);
      }
    }

    // Phase B: deterministic winner selection among verified survivors. Only
    // candidates with a completed independent review are eligible to win.
    // A lone no-targets candidate is promotable by design: work with no checks is acceptable when no criterion requires tests.
    const survivors = entries.filter((e) => e.outcome.passed && e.reviewCompleted);
    if (survivors.length === 0) {
      // No eligible winner. Candidates that passed verification but whose review
      // never completed are still recorded as rejected and their branches are
      // cleaned up, so the worktree is never left with dangling ELIGIBLE
      // candidates or stray pi-eng-* branches (INV-003/004).
      for (const e of entries.filter((x) => x.outcome.passed && !x.reviewCompleted)) {
        await this.ledger.rejectCandidate(
          e.candidate.id,
          wi.id,
          `review did not complete`,
          this.actor(newRunId(), "reviewer"),
        );
        await this.releaseCandidate(e.candidate, wi);
      }
      await this.ledger.updateWorkItem(wi.id, { status: "FAILED" }, actor);
      return {
        work_item: wi,
        risk,
        n_candidates: n,
        entries,
        incumbent_candidate: null,
        evidence_ids: evidenceIds,
        outcome: "failed",
        telemetry: this.telemetry,
      };
    }
    // Score per the selected deterministic winner-selection strategy.
    survivors.sort((a, b) => selectionCompare(a, b, strategy));

    const ownDecisions = new Set<string>();
    // Optional clean-room challenger pass across the top finalists (spec §12.2,
    // §19.3). The challenger independently inspects the leading finalists' diffs
    // and may promote the runner-up if the leader's approach is judged worse.
    if (
      challengeFinalists &&
      survivors.length >= 2 &&
      (risk === "high" || risk === "critical") &&
      challengerMayDisplace(survivors[0]!, survivors[1]!)
    ) {
      const lead = survivors[0]!;
      const runner = survivors[1]!;
      const verdict = await this.challengeFinalists(wi, goal, lead.candidate, runner.candidate);
      if (verdict && verdict.winnerCandidateId === runner.candidate.id) {
        survivors[0] = runner;
        survivors[1] = lead;
        const selection = await this.ledger.recordEntity(
          "decision",
          `challenger selected ${runner.candidate.id} over ${lead.candidate.id} as tournament winner: ${verdict.summary.slice(0, 200)}`,
          "accepted",
          this.actor(newRunId(), "clean-room-challenger"),
          wi.id,
        );
        ownDecisions.add(selection.id);
      }
    }
    // Reject survivors whose review never completed (they lost to the winner or
    // were ineligible), keeping them recorded rather than silently dropped.
    for (const e of entries.filter((x) => !x.winner && x.outcome.passed && !x.reviewCompleted)) {
      await this.ledger.rejectCandidate(
        e.candidate.id,
        wi.id,
        `review did not complete`,
        this.actor(newRunId(), "reviewer"),
      );
      await this.releaseCandidate(e.candidate, wi);
    }
    const winner = survivors[0]!;
    winner.winner = true;

    // Reject the losers (recorded, never silently dropped).
    for (const e of survivors.slice(1)) {
      await this.ledger.rejectCandidate(
        e.candidate.id,
        wi.id,
        `lost tournament to ${winner.candidate.id}`,
        this.actor(newRunId(), "reviewer"),
      );
      await this.releaseCandidate(e.candidate, wi);
    }

    // Phase C: promote the winner via controlled merge. Serialized against other
    // repo-mutating git operations (parallel DAG / tournaments).
    const refused = await this.completionBlockers(winner.candidate, ownDecisions);
    const merge =
      refused.length > 0
        ? { merged: false, conflict: false, reason: `not complete: ${refused.join("; ")}` }
        : this.git
          ? await this.withGitLock(() => this.git!.mergeBranch(winner.candidate.branch))
          : { merged: true, conflict: false, reason: null };
    let outcome: TournamentReport["outcome"] = "failed";
    let incumbent: Candidate | null = null;
    if (merge.merged) {
      await this.ledger.promoteCandidate(winner.candidate.id, wi.id, this.actor(newRunId(), "reviewer"));
      incumbent = winner.candidate;
      outcome = "promoted";
      await this.releaseCandidate(winner.candidate, wi);
    } else {
      await this.ledger.rejectCandidate(
        winner.candidate.id,
        wi.id,
        merge.conflict ? `merge conflict with incumbent` : `merge failed: ${merge.reason ?? "unknown"}`,
        this.actor(newRunId(), "reviewer"),
      );
      await this.releaseCandidate(winner.candidate, wi);
    }

    await this.transitions.settleWorkItem(wi.id, incumbent ? "COMPLETED" : "FAILED", actor);
    return {
      work_item: wi,
      risk,
      n_candidates: n,
      entries,
      incumbent_candidate: incumbent,
      evidence_ids: evidenceIds,
      outcome,
      ...(refused.length > 0 ? { refused_reason: `not complete: ${refused.join("; ")}` } : {}),
      telemetry: this.telemetry,
    };
  }

  // ------------------------------------------------------------------- DAG

  /**
   * Decompose a large goal into an ordered, dependency-aware task DAG (spec
   * §11, §19). A planner worker returns machine-readable tasks (title, kind,
   * risk, depends_on indices, write scope); each is recorded in the ledger with
   * its dependency edges resolved to task ids. The DAG is then runnable via
   * executePlan(), which pushes each task through the standard pipeline.
   */
  async plan(goal: string): Promise<PlanReport> {
    if (this.roadmapComplete && (await this.roadmapComplete())) {
      const wi = await this.ledger.createWorkItem(goal, "medium", [this.cwd], this.actor(newRunId(), "planner"));
      await this.ledger.updateWorkItem(wi.id, { status: "BLOCKED" }, this.actor(newRunId(), "planner"));
      return {
        plan_work_item: wi,
        tasks: [],
        summary: "Blocked: roadmap complete — autonomous stop (no new work invented).",
        outcome: "blocked",
        telemetry: this.telemetry,
      };
    }
    if (!this.git || !this.broker) {
      const wi = await this.ledger.createWorkItem(goal, "medium", [this.cwd], this.actor(newRunId(), "planner"));
      await this.ledger.updateWorkItem(wi.id, { status: "BLOCKED" }, this.actor(newRunId(), "planner"));
      return {
        plan_work_item: wi,
        tasks: [],
        summary: "Blocked: not a git repository.",
        outcome: "blocked",
        telemetry: this.telemetry,
      };
    }
    const risk = classifyRisk(goal);
    const actor = this.actor(newRunId(), "planner");
    const wi = await this.ledger.createWorkItem(goal, risk, [this.cwd], actor);
    await this.ledger.recordEntity("requirement", goal, "open", actor, wi.id);
    const contextText = await this.safeContext(goal, ROLE_BUDGETS.planner.targetTokens, []);

    const task = `You are a task planner. Decompose the goal below into a dependency-aware task DAG.
Each task is one independently-implementable unit that will later be run through the standard engineer pipeline (scout -> implement -> verify -> independent review) against the current repository, in the order you specify.

Return EXACTLY as details.tasks an array of task objects with these fields:
- "title": string (the concrete, self-contained goal for that task)
- "kind": one of "implementation" | "investigation" | "test" | "review"
- "risk": one of "low" | "medium" | "high" | "critical"
- "depends_on": array of 0-based indices into this tasks array that must complete first (may be empty)
- "scope_paths": array of files/directories the task will likely modify (for conflict detection)

Rules:
- Never put two tasks in parallel that write the same file (they conflict).
- Each task must depend only on EARLIER tasks in the array.
- Prefer a small number of coherent tasks (2-6) over many trivial ones.
- The tasks must together cover the whole goal.

Goal: "${goal}"`;
    const { run } = await this.runWorker("planner", task, {
      cwd: this.cwd,
      tools: READ_ONLY_TOOLS,
      context: contextText,
      wi,
      timeoutMs: 240_000,
    });
    const details = run.result.details as { tasks?: Array<PlannerTaskSpec> };
    const raw = Array.isArray(details?.tasks) ? details.tasks.filter(isPlannerTaskSpec) : [];
    // Never silently drop planner output: record a diagnostic when tasks are
    // truncated (cap of 10) or carry invalid dependency references.
    if (raw.length > 10) {
      await this.ledger.recordEntity(
        "decision",
        `plan: planner produced ${raw.length} tasks; truncated to 10 (spec §11 recommends 2-6). Extra tasks dropped.`,
        "accepted",
        actor,
        wi.id,
      );
    }
    for (let i = 0; i < raw.length; i++) {
      const invalid = (raw[i]!.depends_on ?? []).filter(
        (d) => !Number.isInteger(d) || d < 0 || d >= raw.length || d === i,
      );
      if (invalid.length) {
        await this.ledger.recordEntity(
          "finding",
          `plan task ${i} (${raw[i]!.title}) had invalid depends_on ${JSON.stringify(invalid)}; those edges dropped.`,
          "open",
          actor,
          wi.id,
          { severity: "low" },
        );
      }
    }
    const specs = raw.slice(0, 10);
    if (specs.length === 0) {
      await this.ledger.updateWorkItem(wi.id, { status: "FAILED" }, actor);
      return {
        plan_work_item: wi,
        tasks: [],
        summary: run.result.summary,
        outcome: "failed",
        telemetry: this.telemetry,
      };
    }

    // Create tasks, then resolve depends_on (indices) to real task ids.
    const created: Task[] = [];
    for (const s of specs) {
      created.push(await this.ledger.createTask(wi.id, s.title, s.kind, s.risk, actor, s.scope_paths ?? [], []));
    }
    for (let i = 0; i < created.length; i++) {
      const s = specs[i]!;
      const deps = (s.depends_on ?? [])
        .filter((d) => Number.isInteger(d) && d >= 0 && d < created.length && d !== i)
        .map((d) => created[d]!.id);
      if (deps.length) await this.ledger.updateTask(created[i]!.id, { depends_on: deps }, wi.id, actor);
    }
    // The durable plan record behind the Work Graph's plan edges. Observational: it never fails or fails the plan.
    try {
      await this.transitions.recordPlan(
        wi.id,
        created.map((t) => ({ task_id: t.id, title: t.title })),
        actor,
      );
    } catch (error) {
      console.error(`plan record not written for ${wi.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await this.ledger.recordEntity(
      "decision",
      `plan: ${created.length} tasks decomposed for "${goal}" (${run.result.summary.slice(0, 160)})`,
      "accepted",
      actor,
      wi.id,
    );
    this.taskLineage?.scheduleSync();
    return {
      plan_work_item: wi,
      tasks: created,
      summary: run.result.summary,
      outcome: "planned",
      telemetry: this.telemetry,
    };
  }

  /** The optional `plan_review:` gate: null when this exact plan may run, otherwise why not. */
  reviewPlan(planId: string, goal: string, tasks: PlanTaskInput[]): Promise<string | null> {
    return planReviewBlocker({
      ledger: this.ledger,
      repoRoot: this.git?.root ?? this.cwd,
      planId,
      goal,
      tasks,
      agentDir: this.agentDir,
    });
  }

  /**
   * Execute a planned task DAG (spec §11). Runs each task through the standard
   * engineer pipeline in dependency (topological) order, blocks tasks whose
   * dependencies failed, and links each executed task to its result work item.
   * Execution is sequential (single-model constraint) with write-scope conflict
   * detection recorded so conflicting tasks are never run concurrently.
   */
  async executePlan(
    planWorkItemId: string,
    opts: { parallel?: boolean; concurrency?: number } = {},
  ): Promise<DagReport> {
    const release = await this.claimPlan(planWorkItemId);
    try {
      return await this.executeClaimedPlan(planWorkItemId, opts);
    } finally {
      await release();
    }
  }

  /**
   * Take the exclusive right to run a plan, across sessions and processes. Throws when another live session has it;
   * a claim whose session died is taken over. Then catch up with what the previous owner recorded, and fence it off.
   */
  private async claimPlan(planWorkItemId: string): Promise<() => Promise<void>> {
    const ledgerFile = join(this.workDir, "ledger.jsonl");
    const local = `${ledgerFile}#${planWorkItemId}`;
    if (plansRunningHere.has(local)) throw new Error(`Plan ${planWorkItemId} is already running in this session.`);
    plansRunningHere.add(local);
    const resource = `plan:${planWorkItemId}`;
    const release = async () => {
      plansRunningHere.delete(local);
      await this.planCustody?.release(resource);
    };
    try {
      const claim = await this.planCustody?.claim(resource);
      if (claim && !claim.ok)
        throw new Error(`Plan ${planWorkItemId} cannot run here: it is held by ${claim.holder}. Nothing was started.`);
      await this.ledger.refresh();
      this.transitions.adoptGeneration(
        await claimAuthorityGeneration(ledgerFile, this.ledger.highestAuthorityGeneration()),
      );
    } catch (error) {
      await release();
      throw error;
    }
    return release;
  }

  private async executeClaimedPlan(
    planWorkItemId: string,
    opts: { parallel?: boolean; concurrency?: number },
  ): Promise<DagReport> {
    const actor = this.actor(newRunId(), "planner");
    const wi = this.ledger.getWorkItem(planWorkItemId);
    if (!wi) {
      throw new Error(`Unknown plan work item ${planWorkItemId}; run /plan first.`);
    }
    if (this.roadmapComplete && (await this.roadmapComplete())) {
      await this.ledger.updateWorkItem(wi.id, { status: "BLOCKED" }, actor);
      return {
        plan_work_item: wi,
        tasks: [],
        order: [],
        outcome: "blocked",
        summary: "Blocked: roadmap complete — autonomous stop (no new work invented).",
        telemetry: this.telemetry,
      };
    }
    if (!this.git) {
      await this.ledger.updateWorkItem(wi.id, { status: "BLOCKED" }, actor);
      return {
        plan_work_item: wi,
        tasks: [],
        order: [],
        outcome: "blocked",
        summary: "Blocked: not a git repository.",
        telemetry: this.telemetry,
      };
    }
    const tasks = this.ledger.listTasks(wi.id);
    if (tasks.length === 0) {
      await this.ledger.updateWorkItem(wi.id, { status: "FAILED" }, actor);
      return {
        plan_work_item: wi,
        tasks: [],
        order: [],
        outcome: "failed",
        summary: "No tasks in this plan. Run /plan first.",
        telemetry: this.telemetry,
      };
    }

    let order: Task[];
    try {
      order = topoSort(tasks);
    } catch (err) {
      await this.ledger.updateWorkItem(wi.id, { status: "FAILED" }, actor);
      const msg = err instanceof Error ? err.message : String(err);
      await this.ledger.recordEntity("finding", msg, "open", actor, wi.id, { severity: "critical" });
      return { plan_work_item: wi, tasks, order: [], outcome: "failed", summary: msg, telemetry: this.telemetry };
    }

    const unfinished = tasks.some((t) => !["completed", "failed", "blocked"].includes(t.status));
    const refused = unfinished ? await this.reviewPlan(wi.id, wi.goal, ledgerPlanTasks(tasks)) : null;
    if (refused) {
      await this.transitions.blockWorkItem(wi.id, refused, actor);
      return {
        plan_work_item: this.ledger.getWorkItem(wi.id) ?? wi,
        tasks,
        order,
        outcome: "blocked",
        summary: `${refused}\nNo worker was started. Run /execute <request> for a changed plan, or /execute ${wi.id} to ask again for this one.`,
        telemetry: this.telemetry,
      };
    }

    // Record write-scope conflicts among tasks that are otherwise parallelizable
    // (informational; execution is sequential under the single-model constraint).
    for (const [i, a] of order.entries()) {
      for (const b of order.slice(i + 1)) {
        if (a.depends_on.includes(b.id) || b.depends_on.includes(a.id)) continue;
        if (tasksConflict(a, b)) {
          await this.ledger.recordEntity(
            "decision",
            `write-scope conflict: ${a.id} and ${b.id} both modify ${a.scope_paths.filter((p) => b.scope_paths.includes(p)).join(", ")}; will not run concurrently`,
            "accepted",
            actor,
            wi.id,
          );
        }
      }
    }

    const completed: string[] = [];
    const failed: string[] = [];
    const blocked: string[] = [];
    const failedSet = new Set<string>();
    const summaries: string[] = [];
    const seen = new Set<string>();

    // Parallel execution (M13): run independent, write-scope-disjoint tasks
    // concurrently via the Scheduler. The git lock serializes repo mutations
    // so concurrent tasks never race the shared index. When `parallel` is
    // false, execution stays sequential (single-model-safe default).
    let pausedReason: string | undefined;
    const runTask = async (t: Task): Promise<void> => {
      if (pausedReason) return;
      seen.add(t.id);
      // Idempotent re-execution: never re-run a task that already finished.
      if (t.status === "completed") {
        completed.push(t.id);
        summaries.push(`${t.id} already completed (skipped)`);
        return;
      }
      if (t.status === "failed" || t.status === "blocked") {
        failedSet.add(t.id);
        (t.status === "failed" ? failed : blocked).push(t.id);
        summaries.push(`${t.id} previously ${t.status} (skipped)`);
        return;
      }
      // A dependency failed (or was blocked): this task cannot run.
      if (t.depends_on.some((d) => failedSet.has(d))) {
        await this.transitions.settleTask(t.id, "blocked", wi.id, actor);
        this.taskLineage?.scheduleSync();
        failedSet.add(t.id);
        blocked.push(t.id);
        summaries.push(`${t.id} blocked (dependency failed)`);
        return;
      }
      await this.transitions.settleTask(t.id, "started", wi.id, actor);
      this.taskLineage?.scheduleSync();
      summaries.push(`running ${t.id}: ${t.title}`);
      const report = await this.engineer(t.title);
      if (report.outcome === "paused") {
        // The task stays started, so the next run of this plan picks it up again.
        pausedReason ??= report.paused_reason ?? "paused: the model is unavailable";
        summaries.push(`${t.id} ${report.paused_reason}`);
        return;
      }
      if (report.outcome === "promoted") {
        const settled = await this.transitions.settleTask(t.id, "completed", wi.id, actor, report.work_item.id);
        this.taskLineage?.scheduleSync();
        await this.ledger.updateTask(t.id, { result_work_item_id: report.work_item.id }, wi.id, actor);
        if (settled.applied) {
          completed.push(t.id);
          summaries.push(`${t.id} completed -> ${report.work_item.id}`);
        } else {
          // The completion policy refused: not done, and not a failed pipeline either.
          failedSet.add(t.id);
          blocked.push(t.id);
          summaries.push(`${t.id} blocked, completion refused: ${settled.blockers.join("; ")}`);
        }
      } else {
        // The task's own pipeline run failed (not dependency-blocked).
        await this.transitions.settleTask(t.id, "failed", wi.id, actor);
        this.taskLineage?.scheduleSync();
        failedSet.add(t.id);
        failed.push(t.id);
        summaries.push(`${t.id} failed (${report.refused_reason ?? report.outcome})`);
      }
    };

    if (opts.parallel) {
      // Waves of independent, non-conflicting tasks run concurrently; waves are
      // sequential in dependency order. Bounded by the scheduler's concurrency.
      const waves = EngineeringRuntime.computeParallelWaves(tasks);
      const scheduler = new Scheduler({ concurrency: opts.concurrency ?? 2 });
      for (const wave of waves) {
        const outcomes = await scheduler.scheduleAll(
          wave.map((t) => ({ id: t.id, source: wi.id, run: () => runTask(t) })),
        );
        void outcomes;
      }
    } else {
      for (const t of order) {
        await runTask(t);
      }
    }

    if (pausedReason) {
      await this.transitions.blockWorkItem(wi.id, pausedReason, actor);
      summaries.push(`Plan paused. Run /execute ${wi.id} again to continue; finished tasks are not repeated.`);
      return {
        plan_work_item: this.ledger.getWorkItem(wi.id) ?? wi,
        tasks: this.ledger.listTasks(wi.id),
        order: order.map((t) => this.ledger.getTask(t.id) ?? t),
        outcome: "paused",
        summary: summaries.join("\n"),
        telemetry: this.telemetry,
      };
    }

    const status: WorkItemStatus =
      completed.length === tasks.length ? "COMPLETED" : completed.length === 0 ? "FAILED" : "PARTIAL";
    const settledPlan = await this.transitions.settleWorkItem(wi.id, status, actor);
    const outcome: DagReport["outcome"] = !settledPlan.applied
      ? "blocked"
      : status === "COMPLETED"
        ? "completed"
        : status === "FAILED"
          ? "failed"
          : "partial";
    return {
      plan_work_item: wi,
      tasks: this.ledger.listTasks(wi.id),
      order,
      outcome,
      summary: summaries.join("\n"),
      telemetry: this.telemetry,
    };
  }

  /**
   * Assemble + render the context package, degrading to an empty package (and
   * a ledger note) rather than aborting the whole run if the broker fails — a
   * context failure must not silently block otherwise-valid engineering work.
   */
  private async safeContext(goal: string, targetTokens: number, required: string[]): Promise<string> {
    if (!this.broker) return "";
    try {
      const pkg = await this.broker.assembleContext(goal, targetTokens, required);
      return this.broker.renderContext(pkg);
    } catch (err) {
      const note = `context assembly failed: ${String(err)}`;
      await this.ledger.recordEntity("decision", note, "open", this.actor(newRunId(), "planner"), null).catch(() => {});
      emitTelemetry({ level: "warning", text: note });
      return `# Task context (0 tokens, budget ${targetTokens})
(context assembly failed; worker must rely on tools)
`;
    }
  }

  async engineer(goal: string): Promise<EngineerReport> {
    // The status surfaces must never be left showing a task that is over, so
    // "settled" is emitted from a finally — a thrown run clears the footer too.
    let workItemId = "";
    try {
      return await this.engineerInner(goal, (id, phaseGoal) => {
        workItemId = id;
        this.currentPhaseGoal = phaseGoal;
        this.taskLineage?.scheduleSync();
      });
    } finally {
      this.outages.delete(workItemId);
      if (workItemId) this.emitPhase({ workItemId, phase: "settled", goal });
      this.taskLineage?.scheduleSync();
      this.currentWorkItemId = "";
      this.currentPhaseGoal = "";
    }
  }

  private async engineerInner(goal: string, onWorkItem: (id: string, goal: string) => void): Promise<EngineerReport> {
    // Autonomous stop: when the roadmap is complete, do NOT invent new work.
    // Completion is derived (roadmap check), never declared (roadmap spec §13).
    if (this.roadmapComplete && (await this.roadmapComplete())) {
      const wi = await this.ledger.createWorkItem(goal, "medium", [this.cwd], this.actor(newRunId(), "planner"));
      await this.ledger.updateWorkItem(wi.id, { status: "BLOCKED" }, this.actor(newRunId(), "planner"));
      return {
        work_item: wi,
        risk: "medium",
        incumbent_candidate: null,
        scout_summary: "Skipped: roadmap complete — autonomous stop (no new work invented).",
        review_summary: null,
        challenge_summary: null,
        verification: null,
        evidence_ids: [],
        rounds: 0,
        outcome: "stopped",
        telemetry: this.telemetry,
      };
    }
    if (!this.git) {
      return {
        work_item: await this.ledger.createWorkItem(goal, "medium", [this.cwd], this.actor(newRunId(), "planner")),
        risk: "medium",
        incumbent_candidate: null,
        scout_summary: "Skipped: not a git repository.",
        review_summary: null,
        challenge_summary: null,
        verification: null,
        evidence_ids: [],
        rounds: 0,
        outcome: "blocked",
        telemetry: this.telemetry,
      };
    }
    const risk = classifyRisk(goal);
    const wi = await this.ledger.createWorkItem(goal, risk, [this.cwd], this.actor(newRunId(), "planner"));
    await this.ledger.recordEntity("requirement", goal, "open", this.actor(newRunId(), "planner"), wi.id);
    this.currentWorkItemId = wi.id;
    onWorkItem(wi.id, goal);

    // Assemble bounded task context.
    let contextText = await this.safeContext(goal, ROLE_BUDGETS.implementer.targetTokens, []);

    // Scout (medium+).
    let scoutSummary: string | null = null;
    if (risk !== "low") {
      this.emitPhase({ workItemId: wi.id, phase: "scout", goal });
      const scout = await this.scout(wi, goal, contextText);
      scoutSummary = scout?.summary ?? null;
      // The scout identified a concrete change surface: re-assemble the
      // implementer's context with those files as REQUIRED (content slices
      // included), so the implementer starts with the right files instead of
      // re-exploring the repo and burning tool round-trips.
      const scoutFiles = [...new Set(scout?.relevantFiles ?? [])];
      if (scoutFiles.length && this.broker) {
        contextText = await this.safeContext(goal, ROLE_BUDGETS.implementer.targetTokens, scoutFiles);
      }
    }

    // Clean-room challenge (spec §12.2): mandatory for high-risk work, to escape
    // anchoring and protect against a consensus built on a bad premise. The
    // independent assessment is recorded as a ledger decision.
    let challengeSummary: string | null = null;
    const ownDecisions = new Set<string>();
    if ((risk === "high" || risk === "critical") && this.broker) {
      const chal = await this.challenge(wi, goal, contextText);
      if (chal) {
        challengeSummary = chal.summary;
        const assessment = await this.ledger.recordEntity(
          "decision",
          `clean-room challenge: ${chal.assessment}`,
          "open",
          this.actor(newRunId(), "clean-room-challenger"),
          wi.id,
        );
        ownDecisions.add(assessment.id);
      }
    }

    const maxRounds = 3;
    let parentId: string | null = null;
    let incumbent: Candidate | null = null;
    let reviewSummary: string | null = null;
    let lastVerify: VerifyOutcome | null = null;
    const evidenceIds: string[] = [];
    let rounds = 0;
    let feedback = "";
    let refusedReason: string | undefined;

    // An outage says nothing about the candidate, so it must not use up a round or fail the work.
    const pause = async (outage: WorkOutage, candidate: Candidate): Promise<EngineerReport> => {
      const reason = `paused: ${outage.marker} (${redactSecrets(outage.detail).slice(0, 240)})`;
      await this.ledger.rejectCandidate(candidate.id, wi.id, reason, this.actor(newRunId(), "reviewer"));
      await this.releaseCandidate(candidate, wi);
      await this.transitions.blockWorkItem(wi.id, reason, this.actor(newRunId(), "planner"));
      return {
        work_item: this.ledger.getWorkItem(wi.id) ?? wi,
        risk,
        incumbent_candidate: null,
        scout_summary: scoutSummary,
        review_summary: reviewSummary,
        challenge_summary: challengeSummary,
        verification: lastVerify,
        evidence_ids: evidenceIds,
        rounds,
        outcome: "paused",
        paused_reason: reason,
        telemetry: this.telemetry,
      };
    };

    for (let round = 0; round < maxRounds; round++) {
      rounds = round + 1;
      refusedReason = undefined;
      const { candidate, worktreePath } = await this.createCandidateWorktree(
        wi,
        parentId,
        this.actor(newRunId(), "implementer"),
      );

      const implTask = `Implement the goal in this repository:
"${goal}"
Risk level: ${risk}. Make the smallest coherent change. Use the provided context and repository tools. Run a quick targeted check (e.g. the project test command) before finishing.${feedback ? `\n\nPRIOR ATTEMPT FEEDBACK (repair these issues):\n${feedback}` : ""}`;
      this.emitPhase({ workItemId: wi.id, phase: "implement", goal });
      await this.implementIn(wi, candidate, worktreePath, implTask, contextText);
      const implementOutage = this.outages.get(wi.id);
      if (implementOutage) return pause(implementOutage, candidate);

      this.emitPhase({ workItemId: wi.id, phase: "verify", goal });
      const { outcome, evidenceIds: ids, profile } = await this.verify(wi, candidate, worktreePath);
      evidenceIds.push(...ids);
      lastVerify = outcome;

      // Clean up the worktree after verification, keeping the branch until the
      // promotion decision so a promoted candidate can be merged (INV-004).
      if (this.git && worktreePath) {
        await this.git
          .removeWorktree({ path: worktreePath, branch: candidate.branch }, { keepBranch: true })
          .catch(() => {});
      }

      if (!outcome.passed) {
        await this.ledger.rejectCandidate(
          candidate.id,
          wi.id,
          `verification failed: ${outcome.failedStage}`,
          this.actor(newRunId(), "reviewer"),
        );
        await this.releaseCandidate(candidate, wi);
        // Child candidate on next round, with the failing evidence as feedback.
        feedback = `${diffBlock(candidate.diff)}\nVerification failed at stage '${outcome.failedStage}' (exit ${outcome.stages.find((s) => !s.passed)?.exitCode ?? "?"}). Fix it.`;
        parentId = candidate.id;
        if (round === maxRounds - 1) break;
        continue;
      }

      // Independent review (separation of duties, INV-007). A candidate must
      // receive a COMPLETED independent review before it can be promoted; a
      // review that timed out or hit its budget is retried with a fresh session
      // and, if it still fails, treated as a blocking failure (never a clean
      // review).
      const rev = await this.reviewWithRetry(wi, candidate, goal);
      reviewSummary = rev.summary;
      const reviewOutage = rev.completed ? undefined : this.outages.get(wi.id);
      if (reviewOutage) return pause(reviewOutage, candidate);
      const reviewCompleted = rev.completed;
      const findings = materialFindings(this.ledger, candidate.id);

      if (reviewCompleted && findings.length === 0) {
        const refused = await this.completionBlockers(candidate, ownDecisions);
        if (refused.length > 0) {
          const reason = `not complete: ${refused.join("; ")}`;
          await this.ledger.rejectCandidate(candidate.id, wi.id, reason, this.actor(newRunId(), "reviewer"));
          await this.releaseCandidate(candidate, wi);
          feedback = `${diffBlock(candidate.diff)}\nReviewed and correct, but it may not be merged yet:\n${refused.map((r) => `- ${r}`).join("\n")}`;
          refusedReason = reason;
          if (round === maxRounds - 1) break;
          parentId = candidate.id;
          continue;
        }
        // Controlled, evidence-gated promotion (INV-003, INV-005): merge the
        // verified candidate into the incumbent branch, then record it. The merge
        // is serialized through the git lock so parallel DAG legs cannot race it.
        const merge = this.git
          ? await this.withGitLock(() => this.git!.mergeBranch(candidate.branch))
          : { merged: true, conflict: false, reason: null };
        if (merge.merged) {
          await this.ledger.promoteCandidate(candidate.id, wi.id, this.actor(newRunId(), "reviewer"));
          incumbent = candidate;
          await this.releaseCandidate(candidate, wi);
          break;
        }
        // Merge conflict: keep the incumbent immutable, treat as unresolved.
        await this.ledger.rejectCandidate(
          candidate.id,
          wi.id,
          merge.conflict ? `merge conflict with incumbent` : `merge failed: ${merge.reason ?? "unknown"}`,
          this.actor(newRunId(), "reviewer"),
        );
        await this.releaseCandidate(candidate, wi);
        if (round === maxRounds - 1) break;
        parentId = candidate.id;
        continue;
      }
      // Never promote with open material findings OR when the independent
      // review could not complete: reject this candidate and start a fix round;
      // if rounds are exhausted, fail the work item.
      await this.releaseCandidate(candidate, wi);
      const reviewBlocked = !reviewCompleted;
      if (reviewBlocked) {
        // Record a blocking finding so the failure is visible in the ledger and
        // materialFindings reflects it for any downstream caller.
        await this.ledger.recordEntity(
          "finding",
          `Independent review of ${candidate.id} failed to complete (context budget/timeout) after retries; candidate not eligible for promotion.`,
          "open",
          this.actor(newRunId(), "reviewer"),
          wi.id,
          { severity: "critical", candidateId: candidate.id },
        );
      }
      const rejectReason = reviewBlocked
        ? round === maxRounds - 1
          ? `independent review could not complete after ${maxRounds} rounds`
          : `independent review did not complete; retrying with a fresh reviewer`
        : round === maxRounds - 1
          ? `material findings unresolved after ${maxRounds} rounds`
          : `material findings: ${findings.slice(0, 3).join("; ")}`;
      await this.ledger.rejectCandidate(candidate.id, wi.id, rejectReason, this.actor(newRunId(), "reviewer"));
      feedback = reviewBlocked
        ? `${diffBlock(candidate.diff)}\nIndependent review could not complete (context budget/timeout). The next candidate must be independently reviewed before promotion.`
        : `${diffBlock(candidate.diff)}\nReviewer findings to fix:\n${findingsBlock(findings)}`;
      if (round === maxRounds - 1) break;
      parentId = candidate.id;
    }

    await this.transitions.settleWorkItem(wi.id, incumbent ? "COMPLETED" : "FAILED", this.actor(newRunId(), "planner"));

    return {
      work_item: wi,
      risk,
      incumbent_candidate: incumbent,
      scout_summary: scoutSummary,
      review_summary: reviewSummary,
      challenge_summary: challengeSummary,
      verification: lastVerify,
      evidence_ids: evidenceIds,
      rounds,
      outcome: incumbent ? "promoted" : "failed",
      ...(refusedReason ? { refused_reason: refusedReason } : {}),
      telemetry: this.telemetry,
    };
  }
}

function candidateSeq(ledger: Ledger, workItemId: string): number {
  return ledger.listCandidates(workItemId).length + 1;
}
