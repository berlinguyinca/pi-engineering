/**
 * Model switch when a worker's provider quota is exhausted: the next model the operator listed for the role under
 * `quota_fallbacks:` in the GLOBAL engineering.yaml. Never a model picked from the registry on the operator's behalf.
 */
import { classifyInferenceFailure } from "../inference/failureClassifier.ts";
import { loadPolicy } from "../lifecycle/policy.ts";
import type { WorkerRun } from "../workers/WorkerExecutor.ts";
import { sameModel } from "./host/quotaResume.ts";
import { loadValidatedQuotaFallbacks, quotaFallbacksFor } from "./quotaFallbackConfig.ts";

export interface ModelRef {
  provider: string;
  id: string;
}

/** Marker of an outage caused by exhausted quota with no model left to switch to. */
export const QUOTA_EXHAUSTED = "quota_exhausted";

/** `reported` is the worker's own quota signal; a refusal inside the reply only shows in the failed result. */
export function ranOutOfQuota(run: WorkerRun, reported: boolean): boolean {
  if (run.result.status === "completed") return false;
  if (reported) return true;
  const marker = run.result.error ?? run.error ?? "";
  // Providers' own wording ("you exceeded your current quota", "out of credits") is classified as billing.
  return (
    marker.startsWith("transient:") &&
    ["quota", "billing"].includes(classifyInferenceFailure({ error: run.result.summary }).class)
  );
}

/** The first listed model that is registered and has not run out, or why there is none. Reads the settings each time. */
export async function nextQuotaFallback(input: {
  agentDir: string;
  cwd: string;
  role: string;
  exhausted: readonly string[];
  registry: readonly ModelRef[] | null;
}): Promise<{ model: ModelRef } | { reason: string }> {
  const rolePins: Record<string, string | undefined> = {};
  try {
    const { policy } = await loadPolicy({ cwd: input.cwd, agentDir: input.agentDir });
    for (const [role, config] of Object.entries(policy.routing.roles)) rolePins[role] = config?.model;
  } catch {
    // Pins only sharpen the validation.
  }
  const { config, errors } = await loadValidatedQuotaFallbacks(input.agentDir, { registry: input.registry, rolePins });
  if (errors.length > 0)
    return { reason: `quota_fallbacks is invalid, so no model was switched: ${errors.join("; ")}` };
  const listed = quotaFallbacksFor(config, input.role);
  if (listed.length === 0) return { reason: `no quota_fallbacks configured for role ${input.role}` };
  for (const name of listed) {
    if (input.exhausted.some((used) => sameModel(used, name))) continue;
    const model = resolveModel(name, input.registry);
    if (model) return { model };
  }
  return { reason: `every usable quota_fallbacks model for role ${input.role} has run out` };
}

function resolveModel(name: string, registry: readonly ModelRef[] | null): ModelRef | null {
  const known = registry?.find((m) => m.id === name || `${m.provider}/${m.id}` === name);
  if (known) return { provider: known.provider, id: known.id };
  // Without a registry only a full `provider/id` says where to send the request.
  const slash = name.indexOf("/");
  if (registry?.length || slash <= 0) return null;
  return { provider: name.slice(0, slash), id: name.slice(slash + 1) };
}
