/**
 * Engineering lifecycle policy (spec §13).
 *
 * Four layers with fixed precedence — built-in defaults, global config, repo
 * config, session/env overrides. A global config may mark dotted keys as
 * `mandatory`, which the merge re-applies last so a repository can never weaken
 * an organization-wide guarantee (independence, verification, destructive gates).
 *
 * Validation returns actionable errors instead of silently coercing values.
 */

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  DEFAULT_HINDSIGHT_SETTINGS,
  type HindsightSettings,
  validateHindsightSettings,
} from "../blackhole/hindsightSettings.ts";
import type { AdmissionRetrySettings } from "../inference/admissionConfig.ts";
import { normalizeAdmissionConfig, validateAdmissionConfig } from "../inference/admissionConfig.ts";
import type { LifecycleRisk } from "./types.ts";
import { LIFECYCLE_RISKS } from "./types.ts";

export interface RoutingRoleConfig {
  /** Pinned model ref `provider/id`. Empty means route automatically. */
  model?: string;
  /**
   * P2: fallback pin, applied when `model` (typically a gateway-owned route
   * name) is not discovered or is ineligible. Keeps the role's placement
   * stable until the edge serves the route.
   */
  fallback_model?: string;
  /** Preferred provider for this role. */
  provider?: string;
  /** Minimum declared context window. */
  min_context?: number;
  /** Extra hard capability requirements. */
  requires?: string[];
  /** Roles this role may never be served by the same model as. */
  must_differ_from?: string[];
  timeout_ms?: number;
  max_context_tokens?: number;
}

export interface ScoringWeights {
  capability: number;
  observed_quality: number;
  availability: number;
  latency: number;
  cost: number;
  context: number;
  diversity: number;
  local_remote: number;
}

export interface RoutingConfig {
  /** `auto` routes every role; `manual` pins every role and fails when unmet. */
  mode: "auto" | "manual";
  roles: Record<string, RoutingRoleConfig>;
  /** Provider preference order for ties. */
  provider_priority: string[];
  /** Providers never eligible. */
  provider_deny: string[];
  /** When true a provider-configuration change triggers an immediate refresh. */
  refresh_on_provider_change: boolean;
  /** Cache TTL before a background refresh is attempted. */
  discovery_ttl_ms: number;
  scoring: ScoringWeights;
  /** Where observed performance comes from: ledger history, local store, or off. */
  observed_source: "ledger" | "store" | "off";
  /** Minimum samples before observed performance affects ranking. */
  observed_min_samples: number;
  /** How strongly observed quality affects the score (0 disables it). */
  observed_weight: number;
  /** Adopt the routed orchestrator model for the interactive session when it differs. */
  adopt_orchestrator_model: boolean;
  /** Penalty multiplier applied to a model after a failed invocation. */
  failure_penalty: number;
  /** Seconds before a failure penalty decays away. */
  penalty_decay_seconds: number;
}

export interface ReviewConfig {
  /** Independent review is mandatory after meaningful code change. */
  require_independent_review: boolean;
  /** Reviewer must differ from the implementing model. */
  independent_reviewer: boolean;
  /** Reviewer must differ from the session model that wrote the change. */
  reviewer_differs_from_session: boolean;
  max_blocking_findings_to_pass: number;
  /** Roles that must run concurrently when triggered. */
  specialists_enabled: boolean;
  specialist_timeout_ms: number;
  /** Verdicts are only accepted from a routed child session, never the parent. */
  accept_parent_verdict: boolean;
}

export interface VerificationConfig {
  require_before_complete: boolean;
  /** Where verification commands come from, in order. */
  command_sources: ("config" | "package_json" | "ci" | "agents_md" | "makefile")[];
  /** Explicit commands, by kind: { test: ["npm test"], typecheck: ["npm run typecheck"] }. */
  commands: Record<string, string[]>;
  /** Never auto-run commands matching these substrings (operator-controlled). */
  command_deny: string[];
  timeout_ms: number;
  /** A missing required command blocks completion instead of passing vacuously. */
  missing_required_blocks: boolean;
}

export interface VisionConfig {
  enabled: boolean;
  /** Route image review to a vision-capable model even if the parent has vision. */
  force_handoff: boolean;
  /** Prefer local vision models when healthy and capable. */
  prefer_local: boolean;
  /** Cache descriptions keyed by image content hash. */
  cache: boolean;
  cache_dir: string;
  max_images_per_review: number;
  /** Repo/operator-declared screenshot command producing image files. */
  capture_command?: string;
  capture_glob?: string;
  capture_timeout_ms: number;
}

export interface RiskPolicy {
  /** Risk level at or above which a human must approve before execution. */
  pre_execution_approval_at: LifecycleRisk;
  /** Non-interactive behaviour when approval is required but nobody can answer. */
  unattended: "block" | "allow_with_log";
  /** Capabilities that must never be blanket-disabled, only gated. */
  preserve_capabilities: string[];
  /** Extra command patterns forced to a given risk level. */
  command_risk: { pattern: string; risk: LifecycleRisk }[];
}

export interface CompletionGateConfig {
  require: {
    implementation_complete: boolean;
    independent_review_pass: boolean;
    specialist_review_pass: boolean;
    verification_pass: boolean;
    spec_verification_pass: boolean;
    final_verification_pass: boolean;
    no_unresolved_high_risk_findings: boolean;
    tests_when_required: boolean;
  };
}

export interface LifecycleConfig {
  automatic: boolean;
  /** Risk at or above which a plan must exist before implementation. */
  plan_threshold_risk: LifecycleRisk;
  plan_threshold_categories: string[];
  max_remediation_rounds: number;
  /** Where remediation instructions are applied. */
  remediation: "session" | "worker";
  /** Total wall-clock budget for one automatic lifecycle pass. */
  budget_ms: number;
  /** Max concurrent child sessions in a fan-out pass. */
  max_concurrency: number;
  persist_dir: string;
  telemetry: boolean;
  /** Emit a user-visible notification at each lifecycle stage boundary. */
  notify: boolean;
}

/**
 * Worker time limits. There is deliberately NO default duration cap: work runs
 * as long as it shows activity ("if it takes 8h, then it takes 8h"), and only
 * the user ends healthy work early.
 */
export interface MissionLimitsConfig {
  /** No effect: it applied to missions only. Accepted so that existing files load. */
  max_task_wall_clock_ms?: number;
  /** No effect: it applied to missions only. Accepted so that existing files load. */
  max_mission_wall_clock_ms?: number;
  /**
   * Hung-worker detection: a worker with no activity at all (no tool, model
   * output, checkpoint, or inference-wait signal) for this long is resumed
   * from its checkpoint. Default 1 hour.
   */
  worker_inactivity_ms: number;
}

/** How much the foreground agent delegates. All three use the same execution infrastructure. */
export const EXECUTION_PREFERENCES = ["direct", "adaptive", "team"] as const;
export type ExecutionPreference = (typeof EXECUTION_PREFERENCES)[number];

/**
 * Execution preference (Missionless Execution Fabric). Ordinary prompts are
 * answered by the foreground agent; no preference wraps them in a Mission, and
 * none relaxes review, verification or risk gates (those live under `policies`).
 */
export interface ExecutionConfig {
  /** `direct`: explicit delegation only. `adaptive`: delegate when justified. `team`: coordinated multi-agent. */
  preference: ExecutionPreference;
  /**
   * Compatibility switch. When true, an engineering-intent prompt is told to
   * run through the `mission` tool (the pre-MEF behaviour). Default false.
   *
   * @deprecated REMOVED IN MEF Phase 6 Step 2 (2026-12-01): the auto-invoke
   * directive is gone; this flag is now inert. Kept in the type for backward
   * compatibility with existing engineering.yaml files. Will be removed in a
   * future cleanup once no operator config references it. See docs/specs/
   * pi-engineering-missionless-fabric-20261028-v1/PHASE-6-RETIREMENT.md.
   */
  legacy_auto_invoke: boolean;
  /**
   * No effect: it kept a mission on its pinned model, and missions no longer
   * run. Accepted so that existing files load.
   */
  hold_mission_model: boolean;
  /**
   * Ledger tasks and work items are only marked completed when the work read
   * model agrees (`evaluateWorkCompletion`): no live, stalled or failed run, no
   * pending, stale, failed or unknown verification. A refused completion is
   * recorded as blocked with the reason. Set false to restore unchecked
   * completion. Default true.
   */
  strict_completion: boolean;
  /** How often a running worker writes an `agent.heartbeat` event to the Ledger (ms). Default 30s. */
  heartbeat_interval_ms?: number;
  /**
   * A run with no heartbeat for this long is shown as `unknown` (never healthy); a run that heartbeats
   * but records no meaningful progress for this long is `stalled` (ms). Default 5 min.
   */
  stale_after_ms?: number;
  /**
   * How often the compact work status row re-evaluates run liveness while a run is non-terminal (ms). The timer
   * is not running when nothing is live. Default 15s.
   */
  status_refresh_interval_ms?: number;
  /**
   * How many idle sessions (unresolved work, no live run) the compact status row names, most recently active
   * first, before collapsing the rest into `+K idle`. Sessions with a live run are always shown. Default 3;
   * range 0..50.
   */
  status_idle_sessions?: number;
  /**
   * A worker is stopped (failed, `error: "tool-loop"`) when this many consecutive completed tool calls are the
   * same call with the same result and no file-changing call in between (see src/workers/toolLoopGuard.ts).
   * Default 3; range 2..100.
   */
  tool_loop_limit?: number;
}

export interface EngineeringPolicy {
  version: number;
  /** Execution preference; see ExecutionConfig. */
  execution: ExecutionConfig;
  /** Worker time limits (the hung-worker window). */
  limits: MissionLimitsConfig;
  /** Durable memory (Hindsight over the herdr-memory CLI). YAML only; on by default (`enabled: false` turns it off). */
  memory: { hindsight: HindsightSettings };
  /** Dotted keys from the global layer that repository config cannot weaken. */
  mandatory: string[];
  lifecycle: LifecycleConfig;
  routing: RoutingConfig;
  policies: {
    separation_of_duties: {
      enabled: boolean;
      /** Role pairs that must be served by different models. */
      distinct: [string, string][];
    };
    review: ReviewConfig;
    verification: VerificationConfig;
    risk: RiskPolicy;
    completion_gate: CompletionGateConfig;
  };
  vision: VisionConfig;
  /** Provider-level repo policy: which providers may serve which repos. */
  provider_policy: { repo_prefix_deny: Record<string, string[]> };
  /** InferWeave admission-retry tuning (spec 03). Defaults live in admissionConfig. */
  inference?: {
    retry?: {
      admission?: AdmissionRetrySettings;
    };
  };
  /**
   * Pre-implementation plan review (T03). Absent means OFF; see
   * plan/planReviewConfig.ts for the accepted shape.
   */
  plan_review?: unknown;
  /**
   * Optional AutoSpec integration (T04). Absent means the integration is never
   * loaded; see integrations/autospec/config.ts for the accepted shape.
   */
  autospec?: unknown;
}

export const DEFAULT_POLICY: EngineeringPolicy = {
  version: 1,
  execution: {
    preference: "adaptive",
    legacy_auto_invoke: false,
    hold_mission_model: true,
    strict_completion: true,
    heartbeat_interval_ms: 30_000,
    stale_after_ms: 300_000,
    status_refresh_interval_ms: 15_000,
    status_idle_sessions: 3,
    tool_loop_limit: 3,
  },
  limits: {
    worker_inactivity_ms: 3_600_000,
  },
  memory: { hindsight: { ...DEFAULT_HINDSIGHT_SETTINGS, scopes: [...DEFAULT_HINDSIGHT_SETTINGS.scopes] } },
  mandatory: [
    "policies.review.require_independent_review",
    "policies.review.independent_reviewer",
    "policies.completion_gate.require.independent_review_pass",
    "policies.completion_gate.require.verification_pass",
    "policies.completion_gate.require.final_verification_pass",
    "policies.risk.pre_execution_approval_at",
  ],
  lifecycle: {
    automatic: true,
    plan_threshold_risk: "HIGH",
    plan_threshold_categories: ["database", "infra", "security", "migration", "public_api"],
    max_remediation_rounds: 3,
    remediation: "session",
    budget_ms: 900_000,
    max_concurrency: 3,
    persist_dir: ".pi-eng/lifecycle",
    telemetry: true,
    notify: true,
  },
  routing: {
    mode: "auto",
    roles: {},
    provider_priority: [],
    provider_deny: [],
    refresh_on_provider_change: true,
    discovery_ttl_ms: 300_000,
    scoring: {
      capability: 0.3,
      observed_quality: 0.2,
      availability: 0.15,
      latency: 0.05,
      cost: 0.1,
      context: 0.1,
      diversity: 0.05,
      local_remote: 0.05,
    },
    observed_source: "store",
    adopt_orchestrator_model: false,
    observed_min_samples: 5,
    observed_weight: 1,
    failure_penalty: 0.5,
    penalty_decay_seconds: 600,
  },
  policies: {
    separation_of_duties: {
      enabled: true,
      distinct: [
        ["implementer", "reviewer"],
        ["implementer", "verifier"],
        ["reviewer", "spec_verifier"],
      ],
    },
    review: {
      require_independent_review: true,
      independent_reviewer: true,
      reviewer_differs_from_session: true,
      max_blocking_findings_to_pass: 0,
      specialists_enabled: true,
      specialist_timeout_ms: 240_000,
      accept_parent_verdict: false,
    },
    verification: {
      require_before_complete: true,
      command_sources: ["config", "package_json", "ci", "agents_md", "makefile"],
      commands: {},
      command_deny: ["deploy", "release", "publish", "docker push", "terraform apply"],
      timeout_ms: 600_000,
      missing_required_blocks: true,
    },
    risk: {
      pre_execution_approval_at: "CRITICAL",
      unattended: "block",
      preserve_capabilities: [
        "ssh",
        "scp",
        "ansible",
        "systemctl",
        "docker",
        "kubectl",
        "terraform",
        "npm publish",
        "git push",
      ],
      command_risk: [],
    },
    completion_gate: {
      require: {
        implementation_complete: true,
        independent_review_pass: true,
        specialist_review_pass: true,
        verification_pass: true,
        spec_verification_pass: true,
        final_verification_pass: true,
        no_unresolved_high_risk_findings: true,
        tests_when_required: true,
      },
    },
  },
  vision: {
    enabled: true,
    force_handoff: true,
    prefer_local: true,
    cache: true,
    cache_dir: ".pi-eng/lifecycle/vision",
    max_images_per_review: 8,
    capture_glob: "**/*.png",
    capture_timeout_ms: 180_000,
  },
  provider_policy: { repo_prefix_deny: {} },
  inference: {
    retry: {
      admission: {
        // All defaults are owned by admissionConfig.DEFAULT_ADMISSION_RETRY_CONFIG;
        // this stub only exists so the policy carries the key and validates it.
      },
    },
  },
};

export interface PolicyIssue {
  path: string;
  message: string;
  severity: "error" | "warning";
}

export interface PolicyLoadResult {
  policy: EngineeringPolicy;
  issues: PolicyIssue[];
  /** Absolute paths actually read, in precedence order. */
  sources: string[];
}

type Plain = Record<string, unknown>;

function isPlain(v: unknown): v is Plain {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deep merge where `overlay` wins; arrays are replaced, not concatenated. */
export function deepMerge<T>(base: T, overlay: unknown): T {
  if (!isPlain(overlay)) return (overlay === undefined ? base : (overlay as T)) as T;
  if (!isPlain(base)) return overlay as T;
  const out: Plain = { ...(base as unknown as Plain) };
  for (const [k, v] of Object.entries(overlay)) {
    out[k] = isPlain(v) && isPlain(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

function getPath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const part of dotted.split(".")) {
    if (!isPlain(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function setPath(target: Plain, dotted: string, value: unknown): void {
  const parts = dotted.split(".");
  let cur: Plain = target;
  for (const part of parts.slice(0, -1)) {
    if (!isPlain(cur[part])) cur[part] = {};
    cur = cur[part] as Plain;
  }
  cur[parts[parts.length - 1] as string] = value;
}

/** Optional numeric fields: validated only when set (unset means unlimited). */
const OPTIONAL_NUMBER_RANGE_FIELDS: Record<string, [number, number]> = {
  "limits.max_task_wall_clock_ms": [60_000, 2_147_483_647],
  "limits.max_mission_wall_clock_ms": [60_000, 2_147_483_647],
};

const NUMBER_RANGE_FIELDS: Record<string, [number, number]> = {
  "limits.worker_inactivity_ms": [60_000, 2_147_483_647],
  "execution.heartbeat_interval_ms": [5_000, 3_600_000],
  "execution.stale_after_ms": [10_000, 86_400_000],
  "execution.status_refresh_interval_ms": [1_000, 3_600_000],
  "execution.status_idle_sessions": [0, 50],
  "execution.tool_loop_limit": [2, 100],
  "lifecycle.max_remediation_rounds": [0, 20],
  "lifecycle.budget_ms": [10_000, 7_200_000],
  "lifecycle.max_concurrency": [1, 16],
  "routing.observed_min_samples": [1, 1000],
  "policies.review.specialist_timeout_ms": [5_000, 3_600_000],
  "policies.verification.timeout_ms": [5_000, 3_600_000],
};

const BOOLEAN_FIELDS = [
  "lifecycle.automatic",
  "lifecycle.telemetry",
  "lifecycle.notify",
  "execution.legacy_auto_invoke",
  "execution.hold_mission_model",
  "execution.strict_completion",
  "routing.mode",
  "policies.review.require_independent_review",
  "policies.review.independent_reviewer",
  "policies.review.reviewer_differs_from_session",
  "policies.review.specialists_enabled",
  "policies.review.accept_parent_verdict",
  "policies.verification.require_before_complete",
  "vision.enabled",
  "vision.force_handoff",
  "vision.cache",
];

/** Structural validation with actionable messages (spec §27.1). */
export function validatePolicy(policy: EngineeringPolicy): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  const flat = policy as unknown as Plain;

  for (const [path, [min, max]] of Object.entries(NUMBER_RANGE_FIELDS)) {
    const v = getPath(flat, path);
    if (typeof v !== "number" || Number.isNaN(v)) {
      issues.push({ path, message: `expected a number between ${min} and ${max}`, severity: "error" });
    } else if (v < min || v > max) {
      issues.push({ path, message: `${v} is outside the allowed range ${min}..${max}`, severity: "error" });
    }
  }

  for (const [path, [min, max]] of Object.entries(OPTIONAL_NUMBER_RANGE_FIELDS)) {
    const v = getPath(flat, path);
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || Number.isNaN(v) || v < min || v > max) {
      issues.push({
        path,
        message: `expected a number between ${min} and ${max}, or unset for no limit`,
        severity: "error",
      });
    }
  }

  for (const path of BOOLEAN_FIELDS) {
    if (path === "routing.mode") continue;
    const v = getPath(flat, path);
    if (typeof v !== "boolean") issues.push({ path, message: "expected true or false", severity: "error" });
  }

  if (!(EXECUTION_PREFERENCES as readonly unknown[]).includes(policy.execution?.preference)) {
    issues.push({
      path: "execution.preference",
      message: `must be one of ${EXECUTION_PREFERENCES.join(", ")}`,
      severity: "error",
    });
  }
  if (policy.routing.mode !== "auto" && policy.routing.mode !== "manual") {
    issues.push({ path: "routing.mode", message: 'must be "auto" or "manual"', severity: "error" });
  }
  if (!LIFECYCLE_RISKS.includes(policy.lifecycle.plan_threshold_risk)) {
    issues.push({
      path: "lifecycle.plan_threshold_risk",
      message: `must be one of ${LIFECYCLE_RISKS.join(", ")}`,
      severity: "error",
    });
  }
  if (!LIFECYCLE_RISKS.includes(policy.policies.risk.pre_execution_approval_at)) {
    issues.push({
      path: "policies.risk.pre_execution_approval_at",
      message: `must be one of ${LIFECYCLE_RISKS.join(", ")}`,
      severity: "error",
    });
  }
  if (policy.policies.risk.unattended !== "block" && policy.policies.risk.unattended !== "allow_with_log") {
    issues.push({
      path: "policies.risk.unattended",
      message: 'must be "block" or "allow_with_log"',
      severity: "error",
    });
  }
  if (policy.lifecycle.remediation !== "session" && policy.lifecycle.remediation !== "worker") {
    issues.push({
      path: "lifecycle.remediation",
      message: 'must be "session" or "worker"',
      severity: "error",
    });
  }

  const weights = policy.routing.scoring;
  for (const [k, v] of Object.entries(weights)) {
    if (typeof v !== "number" || v < 0 || v > 1) {
      issues.push({ path: `routing.scoring.${k}`, message: "expected a number in 0..1", severity: "error" });
    }
  }
  for (const [a, b] of policy.policies.separation_of_duties.distinct) {
    if (!a || !b) {
      issues.push({
        path: "policies.separation_of_duties.distinct",
        message: `entry [${a}, ${b}] must name two roles`,
        severity: "error",
      });
    }
  }
  for (const [role, cfg] of Object.entries(policy.routing.roles)) {
    if (cfg?.model !== undefined && typeof cfg.model !== "string") {
      issues.push({ path: `routing.roles.${role}.model`, message: "expected a provider/id string", severity: "error" });
    }
    if (cfg?.fallback_model !== undefined && typeof cfg.fallback_model !== "string") {
      issues.push({
        path: `routing.roles.${role}.fallback_model`,
        message: "expected a provider/id string",
        severity: "error",
      });
    }
  }
  if (policy.vision.enabled && policy.vision.force_handoff && policy.policies.review.independent_reviewer) {
    // Not an error: recorded so `/engineering explain` can surface the intent.
    issues.push({
      path: "vision.force_handoff",
      message: "vision review is force-handed-off to a routed vision model",
      severity: "warning",
    });
  }
  issues.push(...validateHindsightSettings(policy.memory?.hindsight));
  if (policy.inference?.retry?.admission !== undefined) {
    issues.push(...validateAdmissionConfig(normalizeAdmissionConfig(policy.inference.retry.admission)));
  }
  return issues;
}

function stripComments(text: string): string {
  return text;
}

export async function readYaml(path: string): Promise<{ raw: unknown; text?: string }> {
  try {
    const text = await readFile(path, "utf-8");
    return { raw: parseYaml(stripComments(text)), text };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { raw: undefined };
    throw err;
  }
}

/** Why a YAML file could not be read, without the parser's message: that quotes the file, which may hold a secret. */
export function unreadableReason(err: unknown): string {
  const { code, linePos } = err as { code?: unknown; linePos?: Array<{ line: number; col: number }> };
  if (typeof code !== "string") return "invalid YAML";
  const at = linePos?.[0];
  return at ? `${code} at line ${at.line}, column ${at.col}` : code;
}

function envOverride(): Plain | undefined {
  const raw = process.env.PI_ENGINEERING_POLICY;
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as Plain;
    return isPlain(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface LoadPolicyOptions {
  cwd: string;
  /** Global config dir (defaults to $PI_CODING_AGENT_DIR or ~/.pi/agent). */
  agentDir?: string;
  /** Extra task/session-level overlay (highest precedence). */
  sessionOverride?: unknown;
  env?: NodeJS.ProcessEnv;
}

/**
 * Load the effective policy. Repository config may weaken anything not marked
 * mandatory; mandatory keys are re-applied from the global layer last.
 */
export async function loadPolicy(opts: LoadPolicyOptions): Promise<PolicyLoadResult> {
  const env = opts.env ?? process.env;
  const agentDir = opts.agentDir ?? env.PI_CODING_AGENT_DIR ?? join(env.HOME ?? "~", ".pi", "agent");
  const sources: string[] = [];
  const issues: PolicyIssue[] = [];

  const globalPath = join(agentDir, "engineering.yaml");
  const repoPath = join(opts.cwd, ".pi", "engineering.yaml");

  let policy = structuredClone(DEFAULT_POLICY);
  const globalResult = await readYaml(globalPath).catch((err: Error) => {
    issues.push({ path: globalPath, message: `unreadable: ${unreadableReason(err)}`, severity: "warning" });
    return { raw: undefined };
  });
  if (globalResult.raw !== undefined) {
    sources.push(globalPath);
    policy = deepMerge(policy, globalResult.raw);
  }

  const repoResult = await readYaml(repoPath).catch((err: Error) => {
    issues.push({ path: repoPath, message: `unreadable: ${unreadableReason(err)}`, severity: "error" });
    return { raw: undefined };
  });
  if (repoResult.raw !== undefined) {
    sources.push(repoPath);
    policy = deepMerge(policy, repoResult.raw);
  }

  const envLayer = envOverride();
  if (envLayer) {
    sources.push("env:PI_ENGINEERING_POLICY");
    policy = deepMerge(policy, envLayer);
  }
  if (opts.sessionOverride !== undefined) {
    sources.push("session");
    policy = deepMerge(policy, opts.sessionOverride);
  }

  // Re-apply mandatory keys from the global layer (cannot be weakened below).
  const mandatoryKeys: string[] = Array.isArray((globalResult.raw as Plain | undefined)?.mandatory)
    ? ((globalResult.raw as Plain).mandatory as unknown[]).filter((k): k is string => typeof k === "string")
    : DEFAULT_POLICY.mandatory;
  for (const key of mandatoryKeys) {
    const globalValue = getPath(globalResult.raw, key);
    if (globalValue === undefined) continue;
    const current = getPath(policy, key);
    if (!weaker(key, current, globalValue)) continue;
    setPath(policy as unknown as Plain, key, globalValue);
    issues.push({
      path: key,
      message: `kept mandatory global value ${JSON.stringify(globalValue)} (repository tried ${JSON.stringify(current)})`,
      severity: "warning",
    });
  }

  const validation = validatePolicy(policy);
  issues.push(...validation);
  return { policy, issues, sources };
}

/**
 * The effective mission time limits for a repository. A policy that fails to
 * load or validate yields the defaults (no caps, one-hour hung-worker window):
 * a broken config must never invent a deadline.
 */
export async function loadMissionLimits(cwd: string, agentDir?: string): Promise<MissionLimitsConfig> {
  try {
    const { policy, issues } = await loadPolicy({ cwd, ...(agentDir ? { agentDir } : {}) });
    if (issues.some((issue) => issue.severity === "error" && issue.path.startsWith("limits."))) {
      return { ...DEFAULT_POLICY.limits };
    }
    return { ...DEFAULT_POLICY.limits, ...policy.limits };
  } catch {
    return { ...DEFAULT_POLICY.limits };
  }
}

/**
 * The effective execution settings for a directory. A policy that fails to
 * load or validate yields the defaults (adaptive, no legacy Mission directive):
 * a broken config must never silently re-enable mandatory Missions.
 */
export async function loadExecutionConfig(cwd: string, agentDir?: string): Promise<ExecutionConfig> {
  try {
    const { policy, issues } = await loadPolicy({ cwd, ...(agentDir ? { agentDir } : {}) });
    if (issues.some((issue) => issue.severity === "error" && issue.path.startsWith("execution."))) {
      return { ...DEFAULT_POLICY.execution };
    }
    return { ...DEFAULT_POLICY.execution, ...policy.execution };
  } catch {
    return { ...DEFAULT_POLICY.execution };
  }
}

export interface HindsightLoadResult {
  settings: HindsightSettings;
  issues: PolicyIssue[];
}

/**
 * The effective `memory.hindsight` settings for a directory: defaults, then the
 * global `engineering.yaml`, then the repository's `.pi/engineering.yaml`. A
 * repository cannot choose the executable (`cli` is global-only), because that
 * would let a cloned repo run an arbitrary program. Any invalid value fails
 * closed: memory stays off and the issues say which key to fix. Never throws.
 */
export function loadHindsightSettings(cwd: string, agentDir?: string): HindsightLoadResult {
  const defaults = (): HindsightSettings => ({
    ...DEFAULT_HINDSIGHT_SETTINGS,
    scopes: [...DEFAULT_HINDSIGHT_SETTINGS.scopes],
  });
  // Fail closed: invalid configuration turns memory off even though it is on by default.
  const off = (issues: PolicyIssue[]): HindsightLoadResult => ({
    settings: { ...defaults(), enabled: false },
    issues,
  });
  const issues: PolicyIssue[] = [];
  try {
    const dir = agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "~", ".pi", "agent");
    // Synchronous on purpose: two tiny files, and the interactive hooks rely on
    // their first step running before they yield.
    const read = (path: string): unknown => {
      try {
        return getPath(parseYaml(readFileSync(path, "utf-8")), "memory.hindsight");
      } catch (err) {
        // A cwd that is not a directory has no repository config; anything else unreadable fails closed.
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOTDIR" || code === "ENOENT") return undefined;
        issues.push({ path, message: `unreadable: ${unreadableReason(err)}`, severity: "error" });
        return undefined;
      }
    };
    const globalLayer = read(join(dir, "engineering.yaml"));
    const repoLayer = read(join(cwd, ".pi", "engineering.yaml"));
    // The global file is authoritative. A cloned repository is untrusted input, so its layer may only
    // opt OUT (`enabled: false`) or NARROW `scopes` to a subset of the global scopes. `cli` and `harness`
    // (which picks the CLI's credential identity), and the timeouts/backoffs, are ignored with a warning.
    let merged: unknown = defaults();
    if (globalLayer !== undefined && globalLayer !== null) {
      if (isPlain(globalLayer)) merged = deepMerge(merged, globalLayer);
      else issues.push({ path: "memory.hindsight", message: "expected a mapping of settings", severity: "error" });
    }
    if (repoLayer !== undefined && repoLayer !== null) {
      if (!isPlain(repoLayer)) {
        issues.push({ path: "memory.hindsight", message: "expected a mapping of settings", severity: "error" });
      } else {
        // Type/range errors in the repository layer still fail closed, whether or not the key is honoured.
        issues.push(...validateHindsightSettings(deepMerge(merged, repoLayer)));
        const base = merged as HindsightSettings;
        const next: Record<string, unknown> = { ...(base as unknown as Record<string, unknown>) };
        const ignore = (key: string, why: string) =>
          issues.push({
            path: `memory.hindsight.${key}`,
            message: `ignored in repository config; ${why}`,
            severity: "warning",
          });
        for (const [key, value] of Object.entries(repoLayer)) {
          if (key === "enabled") {
            if (value === false) next.enabled = false;
            else if (value === true && base.enabled === false)
              ignore(key, "a repository cannot turn memory on over the global setting");
          } else if (key === "scopes") {
            if (Array.isArray(value) && value.every((x) => typeof x === "string" && base.scopes.includes(x))) {
              next.scopes = value;
            } else if (Array.isArray(value)) {
              ignore(key, "a repository may only narrow the global scopes");
            }
          } else if (key in DEFAULT_HINDSIGHT_SETTINGS) {
            ignore(key, "set it in the global engineering.yaml");
          }
        }
        merged = next;
      }
    }
    issues.push(...validateHindsightSettings(merged));
    if (issues.some((i) => i.severity === "error")) return off(issues);
    return { settings: merged as HindsightSettings, issues };
  } catch (err) {
    return off([...issues, { path: "memory.hindsight", message: (err as Error).message, severity: "error" }]);
  }
}

/** Coerce the policy's admission block into a complete, validated config. */
export function admissionConfigFromPolicy(policy: EngineeringPolicy): AdmissionRetrySettings {
  return (policy.inference?.retry?.admission ?? {}) as AdmissionRetrySettings;
}

/** True when `current` weakens a mandatory `required` value. */
function weaker(key: string, current: unknown, required: unknown): boolean {
  if (key.startsWith("policies.") && key.includes("require.")) {
    // A requirement may only be turned off by weakening.
    return current === false && required === true;
  }
  if (key === "policies.risk.pre_execution_approval_at") {
    const order: Record<string, number> = { LOW: 0, NORMAL: 1, HIGH: 2, CRITICAL: 3 };
    return (order[String(current)] ?? -1) > (order[String(required)] ?? -1);
  }
  if (typeof current === "boolean" && typeof required === "boolean") {
    return current === false && required === true;
  }
  if (typeof current === "number" && typeof required === "number") {
    return current > required;
  }
  return false;
}
