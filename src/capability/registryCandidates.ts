/**
 * Gate-role model candidates drawn straight from the Pi model registry, for
 * when routing offers none (no repo policy, or every routed candidate was
 * tried or sits on an unreachable provider).
 */

import type { ModelRef } from "../lifecycle/types.ts";
import { modelKey } from "../lifecycle/types.ts";
import { hasCapability, modelFamily, normalizeModelRecord, sameFamily } from "./modelRecord.ts";
import { ROLE_REQUIREMENTS, routerRoleFor } from "./roles.ts";

/** A model the session registry can serve. */
export interface RegistryModel extends ModelRef {
  contextWindow?: number;
  toolCall?: boolean;
  input?: string[];
  reasoning?: boolean;
}

/** The same hard-capability filter is used for routing and merge-gate availability. */
export function registryModelSupportsRole(
  model: RegistryModel,
  role: string,
  extraRequires: readonly string[] = [],
): boolean {
  const routerRole = routerRoleFor(role);
  if (!routerRole) return false;
  const requirements = ROLE_REQUIREMENTS[routerRole];
  const requires = [...requirements.requires, ...extraRequires];
  if (requires.includes("tool_calling") && model.toolCall !== true) return false;
  const record = normalizeModelRecord({ ...model, source: "session-registry" });
  return (
    requires.every((capability) => hasCapability(record, capability)) &&
    (model.contextWindow ?? 0) >= (requirements.minContext ?? 0)
  );
}

/**
 * Order registry models for a gate role: skip excluded models and skipped
 * providers; put the producers' exact models last (they stay a last resort);
 * then models of a different family than every producer first, then larger
 * context windows first, then by name so the order is stable.
 */
export function rankRegistryModels(
  models: readonly RegistryModel[],
  opts: { exclude: readonly ModelRef[]; producers: readonly ModelRef[]; skipProvider: (provider: string) => boolean },
): RegistryModel[] {
  const excluded = new Set(opts.exclude.map(modelKey));
  const producerKeys = new Set(opts.producers.map(modelKey));
  const independent = (model: ModelRef): boolean =>
    modelFamily(model.id) !== undefined && !opts.producers.some((producer) => sameFamily(producer.id, model.id));
  const seen = new Set<string>();
  const pool = models.filter((model) => {
    const key = modelKey(model);
    if (excluded.has(key) || seen.has(key) || opts.skipProvider(model.provider)) return false;
    seen.add(key);
    return true;
  });
  const tier = (model: RegistryModel): number => (producerKeys.has(modelKey(model)) ? 2 : independent(model) ? 0 : 1);
  return pool.sort(
    (a, b) =>
      tier(a) - tier(b) || (b.contextWindow ?? 0) - (a.contextWindow ?? 0) || modelKey(a).localeCompare(modelKey(b)),
  );
}

/**
 * Keep the models Pi's `enabledModels` patterns allow (case-insensitive globs
 * over `provider/id` or the bare id, an optional `:thinking` suffix ignored).
 * An absent or empty pattern list allows everything.
 */
export function filterEnabledModels<T extends ModelRef>(
  models: readonly T[],
  patterns: readonly string[] | undefined,
): T[] {
  if (!patterns || patterns.length === 0) return [...models];
  const matchers = patterns.map((pattern) => {
    const glob = pattern.replace(/:(off|minimal|low|medium|high|xhigh)$/i, "");
    const source = glob
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${source}$`, "i");
  });
  return models.filter((model) => matchers.some((re) => re.test(modelKey(model)) || re.test(model.id)));
}

/**
 * The models a worker may use when nothing routed it, best first: the operator's default model, then the rest of the
 * `enabledModels` scope. Every available model when nothing enabled is available.
 */
export function operatorModels<T extends ModelRef>(
  available: readonly T[],
  settings: { enabled?: readonly string[]; defaultProvider?: string; defaultModel?: string },
): T[] {
  const scoped = filterEnabledModels(available, settings.enabled);
  const pool = scoped.length > 0 ? scoped : [...available];
  const isDefault = (model: ModelRef) =>
    model.id === settings.defaultModel && (!settings.defaultProvider || model.provider === settings.defaultProvider);
  return [...pool.filter(isDefault), ...pool.filter((model) => !isDefault(model))];
}

/**
 * Whether a reviewer of another family than `reviewerModel` was available, from
 * the same pool the reviewer picker draws on: live models within the operator's
 * `enabledModels` scope, or every live model when nothing enabled is live. A
 * model whose family is unknown, on either side, never counts as different.
 */
export function differentFamilyReviewerAvailable(
  models: readonly RegistryModel[],
  reviewerModel: string,
  options: { enabledPatterns?: readonly string[]; isUnavailable?: (model: ModelRef) => boolean } = {},
): boolean {
  const live = models.filter(
    (model) => !options.isUnavailable?.(model) && registryModelSupportsRole(model, "reviewer"),
  );
  const scoped = filterEnabledModels(live, options.enabledPatterns);
  const pool = scoped.length > 0 ? scoped : live;
  return pool.some((model) => !sameFamily(model.id, reviewerModel));
}
