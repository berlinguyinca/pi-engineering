/**
 * Task Discipline control-plane events: durable audit log for contract lifecycle.
 *
 * Events are keyed by mission/task id and carry stable ids for queryability.
 * The control plane emits these events; the model never writes them directly.
 */

export const CONTRACT_EVENT_TYPES = [
  "TaskContractCreated",
  "TaskContractAmended",
  "ActionDecision",
  "ScopeExpansionRequested",
  "ScopeExpansionResolved",
] as const;

export type ContractEventType = (typeof CONTRACT_EVENT_TYPES)[number];

/** Base shape for all contract events. */
export interface ContractEvent {
  /** Stable, unique id for this event (UUID or similar). */
  id: string;
  /** Event type discriminator. */
  type: ContractEventType;
  /** Mission id this event belongs to (if any). */
  missionId?: string;
  /** Task id this event belongs to. */
  taskId: string;
  /** ISO 8601 timestamp when the event occurred. */
  timestamp: string;
  /** Policy revision at the time of the event (for correlation). */
  policyRevision?: number;
}

/** Emitted when a new task contract is created. */
export interface TaskContractCreatedEvent extends ContractEvent {
  type: "TaskContractCreated";
  /** The initial policy revision. */
  policyRevision: number;
  /** Hash of the contract file for integrity verification. */
  contractHash: string;
}

/** Emitted when a task contract is amended (approval path). */
export interface TaskContractAmendedEvent extends ContractEvent {
  type: "TaskContractAmended";
  /** The new policy revision after amendment. */
  policyRevision: number;
  /** Hash of the amended contract file. */
  contractHash: string;
  /** Ids of amendments that were approved and applied. */
  approvedAmendmentIds: string[];
}

/** Emitted when an action is decided (allowed or denied). */
export interface ActionDecisionEvent extends ContractEvent {
  type: "ActionDecision";
  /** The action that was decided. */
  action: string;
  /** Whether the action was allowed or denied. */
  decision: "allowed" | "denied";
  /** Reason for the decision (for audit). */
  reason?: string;
}

/** Emitted when a scope expansion is requested (denial path). */
export interface ScopeExpansionRequestedEvent extends ContractEvent {
  type: "ScopeExpansionRequested";
  /** The action that was denied and triggered this request. */
  deniedAction: string;
  /** The scope expansion being requested. */
  requestedScope: {
    /** Paths that would need to be writable. */
    writeRoots?: string[];
    /** Hosts that would need to be allowed. */
    allowedHosts?: string[];
    /** Effects that would need to be granted. */
    externalEffects?: string[];
  };
  /** Reason the expansion was requested. */
  reason: string;
}

/** Emitted when a scope expansion is resolved (approved or rejected). */
export interface ScopeExpansionResolvedEvent extends ContractEvent {
  type: "ScopeExpansionResolved";
  /** The request that was resolved. */
  requestId: string;
  /** Whether the expansion was approved or rejected. */
  resolution: "approved" | "rejected";
  /** The new policy revision if approved. */
  policyRevision?: number;
  /** Reason for the resolution. */
  reason?: string;
}

/** Union of all contract event types. */
export type AnyContractEvent =
  | TaskContractCreatedEvent
  | TaskContractAmendedEvent
  | ActionDecisionEvent
  | ScopeExpansionRequestedEvent
  | ScopeExpansionResolvedEvent;

/** In-memory event store for the control plane.
 *
 * Events are persisted keyed by mission/task id for queryability.
 * In production this would be backed by a durable store (Ledger, database, etc.).
 */
export class ContractEventStore {
  private events: Map<string, AnyContractEvent[]> = new Map();

  /** Append an event to the store. */
  append(event: AnyContractEvent): void {
    const key = event.missionId ?? event.taskId;
    const existing = this.events.get(key) ?? [];
    existing.push(event);
    this.events.set(key, existing);
  }

  /** Query events by mission/task id. */
  query(missionIdOrTaskId: string): AnyContractEvent[] {
    return this.events.get(missionIdOrTaskId) ?? [];
  }

  /** Query events by task id (ignoring mission scope). */
  queryByTask(taskId: string): AnyContractEvent[] {
    const result: AnyContractEvent[] = [];
    for (const events of this.events.values()) {
      result.push(...events.filter((e) => e.taskId === taskId));
    }
    return result;
  }

  /** Get all events (for testing/debugging). */
  all(): AnyContractEvent[] {
    const result: AnyContractEvent[] = [];
    for (const events of this.events.values()) {
      result.push(...events);
    }
    return result;
  }

  /** Clear all events (for testing). */
  clear(): void {
    this.events.clear();
  }
}
