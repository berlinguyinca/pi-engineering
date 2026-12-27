import type { Actor, LedgerEvent } from "../core/types.ts";
import type { Ledger } from "../ledger/Ledger.ts";
import type { SyncStore } from "./sync.ts";
import {
  type GithubGateDecision,
  type GithubLinkPatch,
  type GithubLinkRecord,
  type GithubLinkSuggestion,
  type GithubRereviewRequest,
  type GithubStaleSignal,
  linkIdFor,
} from "./types.ts";

type GithubEventType = Extract<LedgerEvent["type"], `github.${string}`>;

const SYSTEM: Actor = { type: "system" };

function patched(link: GithubLinkRecord, patch: GithubLinkPatch): GithubLinkRecord {
  return {
    ...link,
    ...(patch.status ? { status: patch.status } : {}),
    ...(patch.notFoundCount !== undefined ? { notFoundCount: patch.notFoundCount } : {}),
    ...(patch.epoch !== undefined ? { epoch: patch.epoch } : {}),
    observed: { ...link.observed, ...(patch.observed ?? {}) },
  };
}

const copyOf = <T>(value: T | undefined): T | undefined => (value === undefined ? undefined : structuredClone(value));

/**
 * The GitHub records of a repository, kept on its Engineering Ledger as `github.*` events. Any session or process may
 * append. `missionId` on a record is the id of the work it belongs to: a work item, or a mission for old records.
 *
 * Changes show at once in this instance and are written in order; {@link flush} waits for them and reports a failure.
 */
export class LedgerGithubStore implements SyncStore {
  private readonly ledger: Ledger;
  private links = new Map<string, GithubLinkRecord>();
  private suggestions = new Map<string, GithubLinkSuggestion>();
  private staleSignals = new Map<string, GithubStaleSignal>();
  private rereviews = new Map<string, GithubRereviewRequest>();
  private gates = new Map<string, GithubGateDecision>();
  /** Ledger events already applied. */
  private applied = 0;
  private pending = 0;
  private writes: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | undefined;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Wait until every change is durable. Throws when one could not be written; the state is then reread. */
  async flush(): Promise<void> {
    await this.writes;
    const failure = this.failure;
    if (!failure) return;
    this.failure = undefined;
    this.links.clear();
    this.suggestions.clear();
    this.staleSignals.clear();
    this.rereviews.clear();
    this.gates.clear();
    this.applied = 0;
    throw failure.error;
  }

  // ------------------------------------------------------------------- links

  /** Record (or re-record) an explicit link. Idempotent: an identical active link writes nothing. */
  recordGithubLink(record: GithubLinkRecord): GithubLinkRecord {
    this.catchUp();
    const existing = this.links.get(record.linkId);
    if (existing && existing.status === "active" && record.status === "active") return structuredClone(existing);
    this.write("github.link_recorded", record.missionId, { link: record });
    return structuredClone(record);
  }

  /** Apply a reconciliation correction. Returns false (and writes nothing) when it would change nothing. */
  correctGithubLink(linkId: string, patch: GithubLinkPatch, reason: string): boolean {
    this.catchUp();
    const existing = this.links.get(linkId);
    if (!existing || JSON.stringify(patched(existing, patch)) === JSON.stringify(existing)) return false;
    this.write("github.link_corrected", existing.missionId, { linkId, patch, reason });
    return true;
  }

  getGithubLink(linkId: string): GithubLinkRecord | undefined {
    this.catchUp();
    return copyOf(this.links.get(linkId));
  }

  listGithubLinks(workId?: string): GithubLinkRecord[] {
    return this.list(this.links, workId);
  }

  // ------------------------------------------------------------- suggestions

  /** Record a suggestion (never a link). Idempotent per (work, subject, target); skipped when already linked. */
  suggestGithubLink(suggestion: GithubLinkSuggestion): GithubLinkSuggestion | undefined {
    this.catchUp();
    if (this.suggestions.has(suggestion.suggestionId)) return undefined;
    const linked = this.links.get(linkIdFor(suggestion.missionId, suggestion.subject, suggestion.target));
    if (linked?.status === "active") return undefined;
    const pending = { ...suggestion, state: "pending" as const };
    this.write("github.link_suggested", suggestion.missionId, { suggestion: pending });
    return structuredClone(pending);
  }

  resolveGithubSuggestion(
    suggestionId: string,
    resolution: "confirmed" | "dismissed",
    actor: "user" | "system" = "user",
  ): boolean {
    this.catchUp();
    const existing = this.suggestions.get(suggestionId);
    if (existing?.state !== "pending") return false;
    this.write("github.suggestion_resolved", existing.missionId, { suggestionId, resolution, by: actor });
    return true;
  }

  getGithubSuggestion(suggestionId: string): GithubLinkSuggestion | undefined {
    this.catchUp();
    return copyOf(this.suggestions.get(suggestionId));
  }

  listGithubSuggestions(workId?: string): GithubLinkSuggestion[] {
    return this.list(this.suggestions, workId);
  }

  // ---------------------------------------------------- stale heads, re-review

  /** A PR head moved, so evidence bound to the old one is stale. Idempotent. */
  recordGithubStale(signal: GithubStaleSignal): boolean {
    this.catchUp();
    if (this.staleSignals.has(signal.signalId)) return false;
    this.write("github.evidence_stale", signal.missionId, { signal });
    return true;
  }

  listGithubStaleSignals(workId?: string): GithubStaleSignal[] {
    return this.list(this.staleSignals, workId);
  }

  /** A re-review of the new head was requested. Idempotent on the signal, so a repeated tick never asks twice. */
  recordGithubRereview(request: GithubRereviewRequest): boolean {
    this.catchUp();
    if (this.rereviews.has(request.signalId)) return false;
    this.write("github.rereview_requested", request.missionId, { request });
    return true;
  }

  /** Replace the record of a request (an in-flight marker, a retry outcome). The last write wins. */
  updateGithubRereview(request: GithubRereviewRequest): boolean {
    this.catchUp();
    if (!this.rereviews.has(request.signalId)) return false;
    this.write("github.rereview_requested", request.missionId, { request });
    return true;
  }

  getGithubRereview(signalId: string): GithubRereviewRequest | undefined {
    this.catchUp();
    return copyOf(this.rereviews.get(signalId));
  }

  listGithubRereviews(workId?: string): GithubRereviewRequest[] {
    return this.list(this.rereviews, workId);
  }

  // ------------------------------------------------------------------- gates

  /**
   * The merge-gate decision for a PR. Its revision moves only when the head or the decision changes and goes into the
   * lineage event ids: a repeat dedupes, a flip (merge -> wait -> merge) is a new event.
   */
  recordGithubGate(
    missionId: string,
    target: string,
    head: string,
    decision: string,
  ): { gate: GithubGateDecision; previous: GithubGateDecision | undefined } {
    this.catchUp();
    const previous = copyOf(this.gates.get(target));
    if (previous && previous.head === head && previous.decision === decision)
      return { gate: structuredClone(previous), previous };
    const gate = { missionId, target, head, decision, revision: (previous?.revision ?? 0) + 1 };
    this.write("github.gate_decided", missionId, { gate });
    return { gate, previous };
  }

  // ---------------------------------------------------------------- internals

  private list<T extends { missionId: string }>(records: Map<string, T>, workId?: string): T[] {
    this.catchUp();
    return [...records.values()].filter((r) => !workId || r.missionId === workId).map((r) => structuredClone(r));
  }

  private write(type: GithubEventType, workId: string, payload: Record<string, unknown>): void {
    if (!workId) throw new Error(`${type}: the work id is missing`);
    const stored = structuredClone(payload);
    this.apply(type, stored);
    this.pending++;
    // Not attributed to the work item's own history: this must not move the revision its runtime fences on.
    this.writes = this.writes
      .then(async () => {
        if (!this.failure) await this.ledger.emitEvent(type, null, SYSTEM, stored);
      })
      .catch((error: unknown) => {
        this.failure ??= { error };
      })
      .finally(() => {
        this.pending--;
      });
  }

  /**
   * Fold in what the ledger holds beyond the last look, other writers included. Own changes are folded in again, which
   * changes nothing as long as none is still waiting: then the ledger is ahead of this view, never behind it.
   */
  private catchUp(): void {
    if (this.pending > 0 || this.failure) return;
    const events = this.ledger.events();
    for (const event of events.slice(this.applied))
      if (event.type.startsWith("github.")) this.apply(event.type as GithubEventType, event.payload);
    this.applied = events.length;
  }

  private apply(type: GithubEventType, payload: Record<string, unknown>): void {
    const p = structuredClone(payload) as {
      link?: GithubLinkRecord;
      linkId?: string;
      patch?: GithubLinkPatch;
      suggestion?: GithubLinkSuggestion;
      suggestionId?: string;
      resolution?: "confirmed" | "dismissed";
      signal?: GithubStaleSignal;
      request?: GithubRereviewRequest;
      gate?: GithubGateDecision;
    };
    switch (type) {
      case "github.link_recorded":
        if (p.link) this.links.set(p.link.linkId, p.link);
        break;
      case "github.link_corrected": {
        const link = this.links.get(p.linkId ?? "");
        if (link && p.patch) this.links.set(link.linkId, patched(link, p.patch));
        break;
      }
      case "github.link_suggested":
        if (p.suggestion && !this.suggestions.has(p.suggestion.suggestionId))
          this.suggestions.set(p.suggestion.suggestionId, p.suggestion);
        break;
      case "github.suggestion_resolved": {
        const suggestion = this.suggestions.get(p.suggestionId ?? "");
        if (suggestion && p.resolution) suggestion.state = p.resolution;
        break;
      }
      case "github.evidence_stale":
        if (p.signal) this.staleSignals.set(p.signal.signalId, p.signal);
        break;
      case "github.rereview_requested":
        if (p.request) this.rereviews.set(p.request.signalId, p.request);
        break;
      case "github.gate_decided":
        if (p.gate) this.gates.set(p.gate.target, p.gate);
        break;
    }
  }
}
