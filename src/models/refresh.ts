/**
 * The `/refresh-models` operation.
 *
 * Fetch what the gateway serves, reconcile it with `models.json`, and report
 * exactly what changed. Kept out of the extension entry point so the whole
 * operation is testable without a session — the lesson of a scoping fix that
 * shipped unapplied because the only code path exercising it was untested
 * wiring.
 */

import { sharedAdmissionController } from "../gateway/config.ts";
import { acceptsThinkingOff, resolveThinkingOffConfig } from "../request/thinkingPolicy.ts";
import { aliasAmbiguity, aliasView, isRouteName, unadvertisedRouteCandidates } from "./aliasCatalog.ts";
import { type CatalogPlan, type ConfiguredModel, describeCatalogPlan, planCatalogUpdate } from "./catalogPlan.ts";
import {
  DEFAULT_GATEWAY_BASE_URL,
  type GatewayModelEntry,
  fetchGatewayModels,
  gatewayCapacityTotal,
} from "./gatewayCatalog.ts";
import {
  type ModelsConfig,
  providerBaseUrl,
  providerModels,
  readModelsConfigSnapshot,
  withProviderModels,
  writeModelsConfig,
} from "./modelsConfig.ts";
import { type ProviderPolicy, describeProviderPolicy, planProviderPolicy } from "./providerPolicy.ts";

export interface RefreshProgress {
  providerId: string;
  phase: "listing" | "probing" | "complete";
  /** Completed models in this provider, never an estimate of elapsed time. */
  completed: number;
  total: number;
  modelId?: string;
  backingModel?: string;
  attempt?: number;
  elapsedMs: number;
  timeoutMs?: number;
  /**
   * Probes in flight right now. `modelId`, `attempt` and `elapsedMs` describe
   * the oldest of them, so the reading is steady while several run at once.
   */
  inFlight?: number;
}

export interface RefreshOptions {
  modelsPath: string;
  providerId: string;
  /** Overrides the configured base URL. */
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string | null>;
  /** Report what would change without touching the file. */
  dryRun?: boolean;
  /** Remove configured models the gateway no longer lists. Off by default. */
  pruneMissing?: boolean;
  /**
   * Configure aliases only (the gateway's `x_alias` rows plus the prefix
   * aliases derived from its canonical ids), never concrete model ids, so a
   * preempted or renamed model never needs a reconfiguration. On by default;
   * `false` or `PI_MODEL_REFRESH_CONCRETE=1` restores the concrete list. A
   * gateway that offers nothing to alias keeps the concrete list either way.
   */
  aliasesOnly?: boolean;
  /** Generate a tiny completion with every advertised model and keep only successful ones. */
  probeModels?: boolean;
  /** Deadline for one inference probe. */
  probeTimeoutMs?: number;
  /** Maximum inference probes in flight at once. */
  probeConcurrency?: number;
  /** Called at discovery, each probe, and every second while a probe waits. */
  onProgress?: (progress: RefreshProgress) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface RefreshResult {
  plan: CatalogPlan;
  gateway: GatewayModelEntry[];
  baseUrl: string;
  /** True when the provider was configured with aliases rather than concrete ids. */
  aliasOnly: boolean;
  /** Written only when the plan was dirty and this was not a dry run. */
  backupPath?: string;
  written: boolean;
  /** Rendered report, ready to show. */
  lines: string[];
}

export interface ProviderRefreshAuth {
  apiKey?: string;
  headers?: Record<string, string | null>;
  baseUrl?: string;
}

export interface RefreshConfiguredProvidersOptions
  extends Pick<
    RefreshOptions,
    | "modelsPath"
    | "dryRun"
    | "pruneMissing"
    | "probeModels"
    | "probeTimeoutMs"
    | "probeConcurrency"
    | "onProgress"
    | "signal"
    | "fetchImpl"
    | "now"
  > {
  providerIds: string[];
  /** When set, providers outside the allowed gateway hosts are removed (see providerPolicy.ts). */
  providerPolicy?: ProviderPolicy;
  authForProvider?: (providerId: string) => ProviderRefreshAuth | Promise<ProviderRefreshAuth>;
}

export const DEFAULT_PROBE_TIMEOUT_MS = 20_000;
// Backends commonly expose several model aliases through one GPU worker, so
// probes were once strictly sequential to keep refresh from manufacturing its
// own capacity failures. That cost minutes per refresh. Four in flight is safe
// now: a timed-out or capacity-refused probe is `inconclusive` and never prunes
// a model, there is no retry after a timeout, and the deadline is short. A
// capacity refusal under parallel load therefore only leaves a model "not
// verified this time". Callers may still set `probeConcurrency` (1 restores
// the sequential behavior).
export const DEFAULT_PROBE_CONCURRENCY = 4;
/**
 * Small, so the probe never brushes a model's per-slot context, yet the same
 * budget as before: a reasoning model that ignores the thinking-off parameter
 * still needs room to reach a visible "OK".
 */
const PROBE_MAX_TOKENS = 64;
/** A configured reasoning model thinks before it answers: give it room. */
const REASONING_PROBE_MAX_TOKENS = 256;

/**
 * One model's verification verdict.
 *
 * - `working`: produced a completion.
 * - `unavailable` (definitive): the gateway answered 404 / `model_not_found`
 *   AND the model has left its `/models` listing on a re-read. Pruned. A 404
 *   for a model still listed (a worker rejoining during a deploy), or one the
 *   listing cannot confirm, is inconclusive.
 * - `rejected` (definitive): the request was refused as invalid (400/413/422)
 *   even after one retry without optional parameters — a probe incompatibility
 *   or a model fault, not "try again later". Kept as configured, never added.
 * - `inconclusive`: capacity, timeouts, 5xx, transport errors. Kept as
 *   configured, never added.
 * - `systemic`: the refusal applies to every model (authentication, an
 *   account-wide limit); the provider is skipped and nothing is written.
 */
type ProbeResult =
  | { verdict: "working"; note?: string }
  | { verdict: "unavailable"; reason: string }
  | { verdict: "rejected"; reason: string }
  | { verdict: "inconclusive"; reason: string }
  | { verdict: "systemic"; reason: string };

function requestHeaders(opts: Pick<RefreshOptions, "apiKey" | "headers">): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
  };
  for (const [name, value] of Object.entries(opts.headers ?? {})) {
    const existing = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (existing) delete headers[existing];
    if (value !== null) headers[name] = value;
  }
  return headers;
}

function visibleCompletion(payload: unknown): boolean {
  const content = (payload as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content;
  return typeof content === "string" && content.trim().length > 0;
}

function errorCode(payload: unknown): string {
  const error = (payload as { error?: { code?: unknown; reason?: unknown; type?: unknown } })?.error;
  for (const value of [error?.code, error?.reason, error?.type]) {
    if (typeof value === "string" && value.length > 0) return value.toLowerCase();
  }
  return "";
}

/** The gateway's own words for a refusal, bounded and on one line. */
function errorText(payload: unknown, raw: string): string {
  const error = (payload as { error?: unknown })?.error;
  const message =
    typeof error === "string"
      ? error
      : typeof (error as { message?: unknown })?.message === "string"
        ? (error as { message: string }).message
        : payload === null
          ? raw
          : "";
  return message.replace(/\s+/g, " ").trim().slice(0, 240);
}

/** "HTTP 400 upstream_error: Correct the request syntax, …" */
const PROBE_TIMED_OUT = "probe timed out";

function describeRefusal(status: number, code: string, text: string): string {
  return `HTTP ${status}${code ? ` ${code}` : ""}${text ? `: ${text}` : ""}`;
}

function supportsThinkingOff(providerId: string, api: string, baseUrl: string): boolean {
  return acceptsThinkingOff({ api, provider: providerId, baseUrl }, resolveThinkingOffConfig());
}

/**
 * One minimal completion: a fixed one-word prompt, a small output cap, no
 * streaming, no tools, no images. `optional` adds the parameters a model may
 * legitimately reject (`temperature`, and the thinking-off `reasoning_effort`).
 */
async function probeGatewayModel(
  model: GatewayModelEntry,
  baseUrl: string,
  opts: RefreshOptions,
  optional: { disableThinking: boolean } | null,
  maxTokens: number = PROBE_MAX_TOKENS,
  timeoutMs: number = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
  opts.signal?.throwIfAborted();
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await (opts.fetchImpl ?? fetch)(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: requestHeaders(opts),
      body: JSON.stringify({
        model: model.id,
        messages: [{ role: "user", content: "Reply with exactly OK." }],
        max_tokens: maxTokens,
        stream: false,
        ...(optional ? { temperature: 0 } : {}),
        ...(optional?.disableThinking ? { reasoning_effort: "none" } : {}),
      }),
      signal: controller.signal,
    });
    const raw = typeof response.text === "function" ? await response.text().catch(() => "") : "";
    let payload: unknown = null;
    try {
      payload = raw ? JSON.parse(raw) : typeof response.text === "function" ? null : await response.json();
    } catch {
      payload = null;
    }
    if (response.ok) {
      if (visibleCompletion(payload)) return { verdict: "working" };
      // A reasoning model may spend the whole small budget thinking (empty
      // content, finish_reason "length"): an answered request still proves the
      // model is served, which is all verification has to establish.
      const choices = (payload as { choices?: unknown })?.choices;
      if (Array.isArray(choices) && choices.length > 0) {
        return { verdict: "working", note: "served; no visible text within the probe budget" };
      }
      return { verdict: "inconclusive", reason: "HTTP 200 without a completion" };
    }
    const code = errorCode(payload);
    const reason = describeRefusal(response.status, code, errorText(payload, raw));
    const scope = (payload as { error?: { scope?: unknown } })?.error?.scope;
    if (response.status === 401 || response.status === 403 || scope === "account") {
      return { verdict: "systemic", reason };
    }
    if (response.status === 404 || code === "model_not_found") return { verdict: "unavailable", reason };
    if (response.status === 400 || response.status === 413 || response.status === 422) {
      return { verdict: "rejected", reason };
    }
    return { verdict: "inconclusive", reason };
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (timedOut || controller.signal.aborted) return { verdict: "inconclusive", reason: PROBE_TIMED_OUT };
    return { verdict: "inconclusive", reason: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

interface Verification {
  working: GatewayModelEntry[];
  /** Definitively not served: pruned from the configuration. */
  excluded: Array<{ id: string; reason: string }>;
  /** Not verified this time (rejected or inconclusive): kept as configured, never added. */
  held: Array<{ id: string; verdict: "rejected" | "inconclusive"; reason: string }>;
  notes: Array<{ id: string; note: string }>;
  /** Nothing answered and nothing was refused: the run proved nothing either way. */
  allInconclusive?: boolean;
}

async function verifiedGatewayModels(
  gateway: GatewayModelEntry[],
  baseUrl: string,
  opts: RefreshOptions,
  disableThinking: boolean,
  reasoningIds: ReadonlySet<string>,
  relist: () => Promise<GatewayModelEntry[] | null>,
): Promise<Verification> {
  const verdicts = new Array<ProbeResult>(gateway.length);
  let next = 0;
  let completed = 0;
  const timeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  interface InFlight {
    model: GatewayModelEntry;
    attempt: number;
    /** First start of this model across attempts, so elapsed never jumps backwards. */
    started: number;
  }
  const inFlight = new Set<InFlight>();
  // One shared ticker: with several probes running, per-probe tickers would
  // alternate between models. Report the oldest in-flight probe plus a count.
  const emit = (entry: InFlight, phase: "probing" | "complete" = "probing") =>
    opts.onProgress?.({
      providerId: opts.providerId,
      phase,
      completed,
      total: gateway.length,
      modelId: entry.model.id,
      ...(entry.model.backingModel ? { backingModel: entry.model.backingModel } : {}),
      attempt: entry.attempt,
      elapsedMs: Date.now() - entry.started,
      timeoutMs,
      inFlight: inFlight.size,
    });
  const oldestInFlight = () => [...inFlight].sort((a, b) => a.started - b.started)[0];
  const report = () => {
    const oldest = oldestInFlight();
    if (oldest) emit(oldest);
  };
  const heartbeat = opts.onProgress ? setInterval(report, 1000) : undefined;
  const probe = async (
    model: GatewayModelEntry,
    optional: { disableThinking: boolean } | null,
    budget: number,
    attempt: number,
    started: number,
  ) => {
    const entry = { model, attempt, started };
    inFlight.add(entry);
    report(); // the display follows the oldest in-flight probe, not the newest start
    // The retry shares the original deadline instead of earning a fresh one.
    const remaining = timeoutMs - (Date.now() - started);
    try {
      if (remaining <= 0) return { verdict: "inconclusive", reason: PROBE_TIMED_OUT } as ProbeResult;
      return await probeGatewayModel(model, baseUrl, opts, optional, budget, remaining);
    } finally {
      inFlight.delete(entry);
    }
  };
  const workers = Math.max(1, Math.min(opts.probeConcurrency ?? DEFAULT_PROBE_CONCURRENCY, gateway.length));
  try {
    await Promise.all(
      Array.from({ length: workers }, async () => {
        for (;;) {
          const index = next++;
          if (index >= gateway.length) return;
          const model = gateway[index]!;
          const budget =
            reasoningIds.has(model.id) || (model.backingModel !== undefined && reasoningIds.has(model.backingModel))
              ? REASONING_PROBE_MAX_TOKENS
              : PROBE_MAX_TOKENS;
          const started = Date.now();
          let result = await probe(model, { disableThinking }, budget, 1, started);
          // No retry after a timeout: that verdict is inconclusive (the model is
          // kept), so a second wait only doubles the cost of a busy model.
          if (result.verdict === "rejected") {
            // A 400 is most often a parameter this model's backend does not
            // accept. Retry once with only the required fields; a second refusal
            // is the model's definitive answer to the minimal probe.
            const retry = await probe(model, null, budget, 2, started);
            // Whatever else the retry says, the model answered the full probe with
            // a 400: it is never pruned on the retry's word alone.
            result =
              retry.verdict === "working"
                ? { verdict: "working", note: "verified without optional probe parameters" }
                : retry.verdict === "rejected" || retry.verdict === "unavailable"
                  ? result
                  : retry;
          }
          verdicts[index] = result;
          completed += 1;
          // A finished probe only advances the count: the displayed probe stays
          // the oldest one still running, so the panel does not flicker.
          const oldest = oldestInFlight();
          if (oldest && completed < gateway.length) emit(oldest);
          else {
            opts.onProgress?.({
              providerId: opts.providerId,
              phase: completed === gateway.length ? "complete" : "probing",
              completed,
              total: gateway.length,
              modelId: model.id,
              elapsedMs: 0,
            });
          }
        }
      }),
    );
  } finally {
    clearInterval(heartbeat);
  }
  // A single 404 never deletes a model: only one that has also left the
  // gateway's listing is gone. A listing that cannot be re-read confirms nothing.
  if (verdicts.some((result) => result.verdict === "unavailable")) {
    const listed = await relist().catch(() => null);
    const stillListed = new Set((listed ?? []).map((entry) => entry.id));
    verdicts.forEach((result, index) => {
      if (result.verdict !== "unavailable") return;
      if (listed === null || stillListed.has(gateway[index]!.id)) {
        verdicts[index] = {
          verdict: "inconclusive",
          reason: `${result.reason} (${listed === null ? "listing could not be re-read" : "still listed by the gateway"})`,
        };
      }
    });
  }
  const systemic = gateway
    .map((model, index) => ({ model, result: verdicts[index]! }))
    .filter((entry) => entry.result.verdict === "systemic");
  if (systemic.length > 0) {
    throw new Error(
      `model verification was inconclusive: ${systemic
        .map(({ model, result }) => `${model.id}: ${"reason" in result ? result.reason : "systemic failure"}`)
        .join("; ")}`,
    );
  }
  const working = gateway.filter((_, index) => verdicts[index]?.verdict === "working");
  const excluded: Verification["excluded"] = [];
  const held: Verification["held"] = [];
  const notes: Verification["notes"] = [];
  gateway.forEach((model, index) => {
    const result = verdicts[index]!;
    if (result.verdict === "unavailable") excluded.push({ id: model.id, reason: result.reason });
    else if (result.verdict === "rejected" || result.verdict === "inconclusive") {
      held.push({ id: model.id, verdict: result.verdict, reason: result.reason });
    } else if (result.verdict === "working" && result.note) notes.push({ id: model.id, note: result.note });
  });
  if (working.length === 0 && excluded.length === 0 && held.every((entry) => entry.verdict === "inconclusive")) {
    // Nothing answered and nothing was refused (timeouts, capacity): that proves
    // nothing about any model, so it is not a failure and nothing changes.
    return { working, excluded, held, notes, allInconclusive: true };
  }
  if (working.length === 0) {
    throw new Error(
      `none of the ${gateway.length} advertised models produced a usable completion (${[...excluded, ...held]
        .map(({ id, reason }) => `${id}: ${reason}`)
        .join("; ")})`,
    );
  }
  return { working, excluded, held, notes };
}

export interface ConfiguredProviderRefreshResult {
  results: Array<{ providerId: string; result: RefreshResult }>;
  failures: Array<{ providerId: string; error: Error }>;
  /** One restore point for the complete successful batch. */
  backupPath?: string;
  written: boolean;
  /** Providers the gateway policy removes from models.json (on a dry run: would remove). */
  removedProviders: string[];
  lines: string[];
}

async function planProviderRefresh(config: ModelsConfig, opts: RefreshOptions): Promise<RefreshResult> {
  const existing: ConfiguredModel[] = providerModels(config, opts.providerId);
  const baseUrl = opts.baseUrl ?? providerBaseUrl(config, opts.providerId) ?? DEFAULT_GATEWAY_BASE_URL;
  const configuredProvider = config.providers?.[opts.providerId];
  const api = typeof configuredProvider?.api === "string" ? configuredProvider.api : "openai-completions";

  const listing = () =>
    fetchGatewayModels({
      baseUrl,
      providerId: opts.providerId,
      ...(opts.dryRun ? { observeRuntime: false } : {}),
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(opts.headers ? { headers: opts.headers } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
  opts.onProgress?.({ providerId: opts.providerId, phase: "listing", completed: 0, total: 0, elapsedMs: 0 });
  const listed = await listing();
  // Capacity comes from the concrete rows: alias rows carry no slots.
  const capacity = gatewayCapacityTotal(listed);
  const aliasMode = opts.aliasesOnly ?? process.env.PI_MODEL_REFRESH_CONCRETE !== "1";
  const view = aliasMode ? aliasView(listed) : undefined;
  const aliased = view !== undefined && view.entries.length > 0;
  const canProbe = opts.probeModels && api === "openai-completions";
  // Names the listing cannot vouch for: route combinations it omits although
  // they answer, and configured ids it stopped mentioning. They reach the
  // configuration only through a probe that answers, and leave only through one
  // that refuses, because the live listing is wrong in both directions.
  const unadvertised =
    aliased && canProbe && view
      ? unadvertisedRouteCandidates(listed, view, existing)
      : { entries: [] as GatewayModelEntry[], configuredOnly: [] as string[] };
  const advertised = aliased ? [...view.entries, ...unadvertised.entries] : listed;
  // A re-read for verification must look at the same alias view.
  const relisting = aliased ? () => listing().then((entries) => aliasView(entries).entries) : listing;
  if (capacity !== undefined && !opts.dryRun) sharedAdmissionController().applyGatewayCapacity(capacity);
  const reasoningIds = new Set(existing.filter((model) => model.reasoning === true).map((model) => model.id));

  const disableThinking = supportsThinkingOff(opts.providerId, api, baseUrl);
  const verified: Verification = canProbe
    ? await verifiedGatewayModels(advertised, baseUrl, opts, disableThinking, reasoningIds, relisting)
    : { working: advertised, excluded: [], held: [], notes: [] };
  const timeoutSeconds = (opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS) / 1000;
  const gateway = verified.working;
  const configuredIds = new Set(existing.map((model) => model.id));
  // Configured ids the listing does not mention at all, in either direction.
  // Without a probe there is no evidence about them, and the live listing is
  // known to omit routes that answer, so they are kept rather than deleted.
  // A listed concrete id is still pruned in alias mode: that is the contract of
  // configuring the route instead of the build.
  const listedIds = new Set(listed.map((entry) => entry.id));
  const unevidenced =
    aliased && !canProbe ? existing.filter((model) => isRouteName(model.id) && !listedIds.has(model.id)) : [];
  const plan = planCatalogUpdate(existing, gateway, {
    ...(opts.pruneMissing || canProbe || aliased ? { pruneMissing: true } : {}),
    // A model that was not verified this time keeps its configured entry
    // exactly as it was; only a definitive "not served" removes one.
    keep: [
      ...(verified.allInconclusive ? existing.map((model) => model.id) : verified.held.map(({ id }) => id)),
      ...unevidenced.map((model) => model.id),
    ],
  });
  const planLines = describeCatalogPlan(plan).map((line) =>
    canProbe
      ? line
          .replace(/^not on the gateway/, "not working")
          .replace(" — the gateway no longer lists it", " — not advertised or inference probe failed")
      : line,
  );
  const newTimedOut = verified.held.filter(
    ({ id, reason }) => reason === PROBE_TIMED_OUT && !configuredIds.has(id),
  ).length;
  const lines = [
    `${opts.providerId} — ${gateway.length} ${canProbe ? "working" : "advertised"} model(s) on ${baseUrl}`,
    ...(aliased
      ? [
          [
            `Alias-only: ${view.entries.length} advertised alias(es), ${view.droppedConcrete.length} concrete id(s) not configured`,
            unadvertised.entries.length > 0
              ? `; probing ${unadvertised.entries.length} route name(s) the listing omits`
              : "",
            unadvertised.configuredOnly.length > 0
              ? ` (${unadvertised.configuredOnly.length} already configured, kept only if they answer)`
              : "",
            ".",
          ].join(""),
          ...advertised.flatMap((model) => {
            const memberIds = model.members ?? [];
            const sizes = model.sizes && model.sizes.length > 0 ? ` [${model.sizes.join("/")}]` : "";
            const marker = model.origin === "probed" ? " [not advertised; probe decides]" : "";
            const lines = [
              `  alias: ${model.id} → ${memberIds.join(", ") || "(gateway-resolved)"}${sizes} (${model.contextWindow} tokens)${marker}`,
            ];
            // The name is what a session selects, so say out loud when it does
            // not name the weights it currently runs.
            const ambiguous = aliasAmbiguity(model);
            if (ambiguous) lines.push(`  ambiguous: ${model.id} — ${ambiguous}`);
            return lines;
          }),
        ]
      : []),
    ...(canProbe
      ? [
          `Inference-tested ${advertised.length}; excluded ${verified.excluded.length}; not verified ${verified.held.length}.`,
        ]
      : []),
    ...(opts.probeModels && !canProbe ? [`Inference probe skipped for unsupported provider API ${api}.`] : []),
    ...verified.excluded.map(({ id, reason }) => `  excluded: ${id} — ${reason}`),
    ...verified.held.map(({ id, verdict, reason }) =>
      reason === PROBE_TIMED_OUT && !configuredIds.has(id)
        ? `  ${id}: timed out after ${timeoutSeconds}s, not added — rerun with --timeout 120`
        : `  ${verdict}: ${id} — ${reason} (${configuredIds.has(id) ? "kept as configured" : "not added"})`,
    ),
    ...(verified.allInconclusive
      ? [
          `  no model could be verified within ${timeoutSeconds}s; configuration kept — raise --timeout (e.g. --timeout 120)`,
        ]
      : newTimedOut > 0
        ? [
            `  ${newTimedOut} new model(s) timed out and were not added; rerun with --timeout 120 to add slow or cold-loading models.`,
          ]
        : []),
    ...verified.notes.map(({ id, note }) => `  note: ${id} — ${note}`),
    ...(unevidenced.length > 0
      ? [
          `  kept without evidence: ${unevidenced
            .map((model) => model.id)
            .join(", ")} — the listing does not mention them and no probe was run`,
        ]
      : []),
    // In alias-only mode the `alias:` lines above already name the members, the
    // sizes they run, and the window, so repeating each route adds noise.
    ...(aliased
      ? []
      : gateway
          .filter((model) => model.alias)
          .map(
            (model) => `  route: ${model.id}${model.backingModel ? ` → ${model.backingModel}` : ""} (gateway alias)`,
          )),
    ...planLines,
  ];
  return { plan, gateway, baseUrl, aliasOnly: aliased, written: false, lines };
}

/**
 * Refresh one provider's models from its gateway.
 *
 * Reads the config BEFORE fetching so a malformed `models.json` fails before
 * any network call, and writes only when something actually changed — a refresh
 * that rewrites an identical file still churns a backup and a mtime for nothing.
 */
export async function refreshProviderModels(opts: RefreshOptions): Promise<RefreshResult> {
  const { config, contents } = readModelsConfigSnapshot(opts.modelsPath);
  const result = await planProviderRefresh(config, opts);

  if (!result.plan.dirty || opts.dryRun) {
    if (result.plan.dirty && opts.dryRun) result.lines.push("Dry run — nothing written.");
    return result;
  }

  opts.signal?.throwIfAborted();
  const write = writeModelsConfig(
    opts.modelsPath,
    withProviderModels(config, opts.providerId, result.plan.next),
    (opts.now ?? (() => new Date()))(),
    "model-refresh",
    contents,
  );
  result.lines.push(`Wrote ${opts.modelsPath}`);
  if (write.backupPath) result.lines.push(`Previous version kept at ${write.backupPath}`);
  result.lines.push("Restart Pi or run /reload for the new models to take effect.");

  return {
    ...result,
    written: true,
    ...(write.backupPath ? { backupPath: write.backupPath } : {}),
  };
}

/** Refresh configured providers independently so one bad host cannot block the rest. */
export async function refreshConfiguredProviders(
  opts: RefreshConfiguredProvidersOptions,
): Promise<ConfiguredProviderRefreshResult> {
  // Parse once before entering the per-provider recovery loop. A malformed
  // source file is not a provider failure and must never be replaced.
  const snapshot = readModelsConfigSnapshot(opts.modelsPath);
  const policyPlan = opts.providerPolicy
    ? planProviderPolicy(snapshot.config, opts.providerPolicy)
    : { violations: [], next: snapshot.config };
  const removed = new Set(policyPlan.violations.map(({ providerId }) => providerId));
  let nextConfig = opts.dryRun ? snapshot.config : policyPlan.next;
  const results: ConfiguredProviderRefreshResult["results"] = [];
  const failures: ConfiguredProviderRefreshResult["failures"] = [];
  const lines: string[] = opts.providerPolicy
    ? describeProviderPolicy(policyPlan.violations, opts.providerPolicy, opts.dryRun === true)
    : [];

  for (const providerId of opts.providerIds) {
    if (removed.has(providerId)) continue;
    try {
      opts.signal?.throwIfAborted();
      const auth = (await opts.authForProvider?.(providerId)) ?? {};
      opts.signal?.throwIfAborted();
      const result = await planProviderRefresh(nextConfig, {
        modelsPath: opts.modelsPath,
        providerId,
        ...(auth.baseUrl ? { baseUrl: auth.baseUrl } : {}),
        ...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
        ...(auth.headers ? { headers: auth.headers } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.pruneMissing ? { pruneMissing: true } : {}),
        ...(opts.probeModels ? { probeModels: true } : {}),
        ...(opts.probeTimeoutMs !== undefined ? { probeTimeoutMs: opts.probeTimeoutMs } : {}),
        ...(opts.probeConcurrency !== undefined ? { probeConcurrency: opts.probeConcurrency } : {}),
        ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      opts.signal?.throwIfAborted();
      if (result.plan.dirty && opts.dryRun) result.lines.push("Dry run — nothing written.");
      if (result.plan.dirty && !opts.dryRun) {
        nextConfig = withProviderModels(nextConfig, providerId, result.plan.next);
      }
      results.push({ providerId, result });
      lines.push(...result.lines);
    } catch (cause) {
      opts.signal?.throwIfAborted();
      const error = cause instanceof Error ? cause : new Error(String(cause));
      failures.push({ providerId, error });
      lines.push(`${providerId} — skipped: ${error.message}. Existing configuration kept.`);
    }
  }

  const dirty = removed.size > 0 || results.some(({ result }) => result.plan.dirty);
  if (!dirty || opts.dryRun) {
    if (opts.dryRun && removed.size > 0 && !lines.some((line) => line.startsWith("Dry run"))) {
      lines.push("Dry run — nothing written.");
    }
    return { results, failures, written: false, removedProviders: [...removed], lines };
  }

  opts.signal?.throwIfAborted();
  const write = writeModelsConfig(
    opts.modelsPath,
    nextConfig,
    (opts.now ?? (() => new Date()))(),
    "model-refresh",
    snapshot.contents,
  );
  const commonLines = [`Wrote ${opts.modelsPath}`];
  if (write.backupPath) commonLines.push(`Previous version kept at ${write.backupPath}`);
  commonLines.push("Restart Pi or run /reload for the new models to take effect.");
  lines.push(...commonLines);

  for (const entry of results) {
    if (!entry.result.plan.dirty) continue;
    entry.result = {
      ...entry.result,
      written: true,
      ...(write.backupPath ? { backupPath: write.backupPath } : {}),
    };
  }

  return {
    results,
    failures,
    ...(write.backupPath ? { backupPath: write.backupPath } : {}),
    written: true,
    removedProviders: [...removed],
    lines,
  };
}
