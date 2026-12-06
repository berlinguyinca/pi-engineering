/**
 * Gateway-only provider policy for `models.json`.
 *
 * Every Pi instance in the fabric points at one gateway. A local provider that
 * creeps back into `models.json` (a leftover vLLM, a hand-added endpoint) silently
 * bypasses per-device keys, routing and usage accounting. `/model-refresh` is the
 * one command that already rewrites this file, so it also enforces the policy:
 * providers whose `baseUrl` host is not allowlisted are reported and removed, with
 * the usual backup taken by `writeModelsConfig`.
 *
 * Hosts that legitimately need another endpoint opt in explicitly through
 * `PI_ENG_ALLOWED_PROVIDER_HOSTS` (comma-separated hostnames; `*` disables the
 * policy). Only hostnames are ever reported, never URLs, which may carry secrets.
 */

import type { ModelsConfig } from "./modelsConfig.ts";
import type { CanonicalProviders } from "./providerSync.ts";

/** Hosts a provider may point at unless the operator says otherwise. */
export const DEFAULT_ALLOWED_PROVIDER_HOSTS: readonly string[] = ["llm.metabolomics.us"];

/** Environment variable holding the explicit allowlist override. */
export const ALLOWED_PROVIDER_HOSTS_ENV = "PI_ENG_ALLOWED_PROVIDER_HOSTS";

export interface ProviderPolicy {
  /** Lower-case hostnames; `*` allows everything. */
  allowedHosts: readonly string[];
}

export interface ProviderViolation {
  providerId: string;
  /** The offending hostname, or a description when there is none to show. */
  host: string;
}

export interface ProviderPolicyPlan {
  violations: ProviderViolation[];
  /** `config` without the violating providers; the same object when compliant. */
  next: ModelsConfig;
}

/** Resolve the policy from the environment: explicit override, else the gateway default. */
export function resolveProviderPolicy(env: NodeJS.ProcessEnv = process.env): ProviderPolicy {
  const raw = env[ALLOWED_PROVIDER_HOSTS_ENV];
  const hosts = (raw ?? "")
    .split(",")
    .map((h) => normalizeHost(h.trim()))
    .filter(Boolean);
  return { allowedHosts: hosts.length > 0 ? hosts : DEFAULT_ALLOWED_PROVIDER_HOSTS };
}

/** Lower-case, no IPv6 brackets, no trailing dot: `[::1]` and `host.` match `::1` and `host`. */
function normalizeHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function hostOf(baseUrl: unknown): string | undefined {
  if (typeof baseUrl !== "string" || baseUrl.length === 0) return undefined;
  try {
    return normalizeHost(new URL(baseUrl).hostname);
  } catch {
    return undefined;
  }
}

/** Find providers outside the policy and the config with them removed. */
export function planProviderPolicy(config: ModelsConfig, policy: ProviderPolicy): ProviderPolicyPlan {
  if (policy.allowedHosts.includes("*")) return { violations: [], next: config };
  const allowed = policy.allowedHosts.map((h) => normalizeHost(h.trim()));
  const violations: ProviderViolation[] = [];
  const kept: NonNullable<ModelsConfig["providers"]> = {};
  for (const [providerId, provider] of Object.entries(config.providers ?? {})) {
    const host = hostOf(provider?.baseUrl);
    if (host !== undefined && allowed.includes(host)) {
      kept[providerId] = provider;
    } else {
      violations.push({ providerId, host: host ?? "(no valid baseUrl)" });
    }
  }
  if (violations.length === 0) return { violations, next: config };
  return { violations, next: { ...config, providers: kept } };
}

/**
 * Split a canonical (`/model-sync`) definition into the providers the policy
 * permits and the ones it refuses, so sync never adds a provider that the next
 * refresh would remove again.
 */
export function screenCanonicalProviders(
  canonical: CanonicalProviders,
  policy: ProviderPolicy,
): { canonical: CanonicalProviders; refused: ProviderViolation[] } {
  const { violations } = planProviderPolicy({ providers: canonical.providers }, policy);
  const refused = new Set(violations.map(({ providerId }) => providerId));
  return {
    canonical: {
      providers: Object.fromEntries(Object.entries(canonical.providers).filter(([id]) => !refused.has(id))),
    },
    refused: violations,
  };
}

/** Operator-facing lines describing what the policy found. */
export function describeProviderPolicy(
  violations: readonly ProviderViolation[],
  policy: ProviderPolicy,
  dryRun: boolean,
): string[] {
  if (violations.length === 0) return [];
  const verb = dryRun ? "would remove" : "removed";
  return [
    `Gateway policy: ${verb} ${violations.length} provider(s) outside ${policy.allowedHosts.join(", ")}: ${violations
      .map(({ providerId, host }) => `${providerId} (${host})`)
      .join(", ")}.`,
    `Set ${ALLOWED_PROVIDER_HOSTS_ENV} to allow other hosts (or "*" to disable the policy).`,
  ];
}
