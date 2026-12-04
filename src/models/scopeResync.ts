/**
 * Keeping the running session's model scope in step with `/model-refresh`.
 *
 * Pi resolves `enabledModels` (`metabolomics/*`) once, at startup, into the
 * session's scoped models, and `ctx.reload()` neither refreshes the model
 * registry nor resolves the scope again. A model the refresh just added
 * therefore stays invisible to `/model <id>`, Ctrl+P cycling, the picker's
 * scoped view and the footer until Pi restarts.
 *
 * Pi's extension API has no setter for the scope: `ctx.scopedModels` is a
 * read-only view. It is, in the Pi versions this extension targets, the very
 * array the session holds, so the scope is re-resolved here against the
 * refreshed registry (with the same globs `enabledModels` uses) and written
 * back into that array in place. Limitation: this relies on that identity. If a
 * future Pi hands out a copy, the caller re-reads `ctx.scopedModels` and tells the operator to restart; nothing is silently half-updated.
 */

import type { ScopedModel } from "@earendil-works/pi-coding-agent";
import { filterEnabledModels } from "../capability/registryCandidates.ts";
import { modelKey } from "../lifecycle/types.ts";

type ScopeModel = ScopedModel["model"];

const THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh)$/i;

export interface ScopeResyncResult {
  /** `provider/id` keys that entered the scope. */
  added: string[];
  /** `provider/id` keys that left the scope. */
  removed: string[];
  /** Patterns that match no model in the refreshed registry. */
  unmatched: string[];
  /** Every `provider/id` key the scope should now hold; empty when nothing was resolved. */
  resolved: string[];
  /** False when the scope could not be written back (see the module note). */
  applied: boolean;
}

/**
 * Re-resolve `patterns` against `models` and write the result into `scoped`.
 * An empty scope means "no scoping" in Pi (every model is usable) and stays so.
 */
export function resyncScopedModels(
  scoped: readonly ScopedModel[],
  patterns: readonly string[] | undefined,
  models: readonly ScopeModel[],
): ScopeResyncResult {
  const result: ScopeResyncResult = { added: [], removed: [], unmatched: [], resolved: [], applied: true };
  if (!patterns || patterns.length === 0) return result;

  const previous = new Map(scoped.map((entry) => [modelKey(entry.model), entry]));
  const next = new Map<string, ScopedModel>();
  for (const pattern of patterns) {
    const matches = filterEnabledModels(models, [pattern]);
    if (matches.length === 0) result.unmatched.push(pattern);
    const level = THINKING_SUFFIX.exec(pattern)?.[1]?.toLowerCase() as ScopedModel["thinkingLevel"];
    for (const model of matches) {
      const key = modelKey(model);
      if (next.has(key)) continue;
      const thinkingLevel = level ?? previous.get(key)?.thinkingLevel;
      next.set(key, { model, ...(thinkingLevel ? { thinkingLevel } : {}) });
    }
  }
  // Scoping that resolves to nothing would lock every model out; Pi treats an
  // empty scope as "unscoped", so keep what the session has rather than guess.
  if (scoped.length === 0 || next.size === 0) return result;

  result.resolved = [...next.keys()];
  result.added = [...next.keys()].filter((key) => !previous.has(key));
  result.removed = [...previous.keys()].filter((key) => !next.has(key));
  try {
    (scoped as ScopedModel[]).splice(0, scoped.length, ...next.values());
  } catch {
    result.applied = false;
  }
  return result;
}

/**
 * Whether `live`, re-read after the resync, holds exactly the resolved scope
 * (additions and removals). False means the write went to a copy.
 */
export function scopeReached(live: readonly ScopedModel[], result: ScopeResyncResult): boolean {
  if (!result.applied) return false;
  if (result.resolved.length === 0) return true;
  const keys = live.map((entry) => modelKey(entry.model));
  return keys.length === result.resolved.length && result.resolved.every((key, i) => keys[i] === key);
}
