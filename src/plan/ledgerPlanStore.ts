/**
 * Plan requests and their review records on the Engineering Ledger.
 *
 * `pi-engineering plan` (standalone and `--from-autospec`) keeps each request as
 * one work item in `<store>/ledger.jsonl`, with the plan revisions, the review
 * policy applied and the decisions as events of that work item. Replaying the
 * log restores them, so a repeated request gets the recorded answer.
 *
 * `PlanLedger` is synchronous and Ledger appends are not. Records are visible at
 * once and written in order; `flush` waits for them and throws if one failed, so
 * a caller must flush before it reports a go-ahead.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Actor, LedgerEvent, RiskLevel } from "../core/types.ts";
import { Ledger } from "../ledger/Ledger.ts";
import {
  MemoryPlanLedger,
  type PlanDecisionRecord,
  type PlanLedger,
  type PlanPolicyRecord,
  type PlanRevisionRecord,
} from "./planRecords.ts";

const ACTOR: Actor = { type: "system" };
const requestKey = (id: string): string => `plan-request:${id}`;

export interface PlanRequest {
  id: string;
  title: string;
  goal: string;
  repository: string;
  baseRef: string;
  risk: RiskLevel;
  /** Digest of the whole request. Set when one id must always mean the same request. */
  requestHash?: string;
}

type PlanRecord =
  | { kind: "revision"; record: PlanRevisionRecord }
  | { kind: "policy"; record: PlanPolicyRecord }
  | { kind: "decision"; record: PlanDecisionRecord };

export class LedgerPlanStore implements PlanLedger {
  private readonly ledger: Ledger;
  private readonly records = new MemoryPlanLedger();
  private readonly projections = new Map<string, unknown>();
  private pending: Promise<void> = Promise.resolve();
  private failure: unknown;

  private constructor(ledger: Ledger) {
    this.ledger = ledger;
    for (const event of ledger.events()) this.replay(event);
  }

  static async open(dir: string): Promise<LedgerPlanStore> {
    await mkdir(dir, { recursive: true });
    return new LedgerPlanStore(await Ledger.create(join(dir, "ledger.jsonl")));
  }

  /** The plan records of a Ledger that is already open, such as the session's. */
  static over(ledger: Ledger): LedgerPlanStore {
    return new LedgerPlanStore(ledger);
  }

  /**
   * Register a request. `conflict` means the id is already taken: by a different
   * request, or by a work item that is not a plan request.
   */
  async begin(request: PlanRequest): Promise<"ready" | "conflict"> {
    const now = new Date().toISOString();
    if (this.ledger.getWorkItem(request.id) && !this.creation(request.id)) return "conflict";
    // The key makes two processes that race on one id share a single creation event.
    const created = await this.ledger.emitEvent(
      "work_item.created",
      request.id,
      ACTOR,
      {
        workItem: {
          id: request.id,
          goal: request.goal,
          risk: request.risk,
          status: "DEFINED",
          repositories: [request.repository],
          created_at: now,
          updated_at: now,
          current_candidate_id: null,
          incumbent_candidate_id: null,
        },
        plan_request: { title: request.title, base_ref: request.baseRef, hash: request.requestHash ?? null },
      },
      { idempotency_key: requestKey(request.id) },
    );
    const stored = created.payload.plan_request as { hash?: string | null } | undefined;
    return (stored?.hash ?? null) === (request.requestHash ?? null) ? "ready" : "conflict";
  }

  private creation(id: string): LedgerEvent | undefined {
    return this.ledger.events(id).find((e) => e.idempotency_key === requestKey(id));
  }

  private replay(event: LedgerEvent): void {
    if (event.type === "plan.review_recorded") this.keep(event.payload as unknown as PlanRecord);
    if (event.type === "plan.projected" && event.work_item_id)
      this.projections.set(event.work_item_id, event.payload.projection);
  }

  private keep(entry: PlanRecord): void {
    if (entry.kind === "revision") this.records.appendPlanRevision(entry.record);
    else if (entry.kind === "policy") this.records.appendPlanPolicy(entry.record);
    else if (entry.kind === "decision") this.records.appendPlanDecision(entry.record);
  }

  private append(entry: PlanRecord): void {
    this.keep(entry);
    this.write("plan.review_recorded", entry.record.missionId, structuredClone(entry));
  }

  /** One failed write stops the ones after it, so the log never holds a decision without its revision. */
  private write(type: LedgerEvent["type"], id: string, payload: Record<string, unknown>): void {
    this.pending = this.pending.then(async () => {
      if (this.failure) return;
      try {
        await this.ledger.emitEvent(type, id, ACTOR, payload);
      } catch (error) {
        this.failure = error;
      }
    });
  }

  async flush(): Promise<void> {
    await this.pending;
    if (this.failure) throw this.failure;
  }

  appendPlanRevision(record: PlanRevisionRecord): void {
    this.append({ kind: "revision", record });
  }
  appendPlanPolicy(record: PlanPolicyRecord): void {
    this.append({ kind: "policy", record });
  }
  appendPlanDecision(record: PlanDecisionRecord): void {
    this.append({ kind: "decision", record });
  }
  listPlanRevisions(id: string): PlanRevisionRecord[] {
    return this.records.listPlanRevisions(id);
  }
  listPlanPolicies(id: string): PlanPolicyRecord[] {
    return this.records.listPlanPolicies(id);
  }
  listPlanDecisions(id: string): PlanDecisionRecord[] {
    return this.records.listPlanDecisions(id);
  }

  /** What was last drawn in Herdr for this request, so a re-plan can withdraw what it dropped. */
  projection<T>(id: string): T | undefined {
    return structuredClone(this.projections.get(id)) as T | undefined;
  }

  recordProjection(id: string, projection: object): void {
    this.projections.set(id, structuredClone(projection));
    this.write("plan.projected", id, { projection: structuredClone(projection) });
  }
}
