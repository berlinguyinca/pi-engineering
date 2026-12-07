import assert from "node:assert";
import { createHash } from "node:crypto";
/**
 * Tests for Task Discipline control-plane events and amendment flow.
 */
import { beforeEach, describe, it } from "node:test";
import { type TaskContract, approveAmendment, parseContract, recordDenial } from "../../src/taskDiscipline/contract.ts";
import {
  type ActionDecisionEvent,
  ContractEventStore,
  type ScopeExpansionRequestedEvent,
  type ScopeExpansionResolvedEvent,
  type TaskContractAmendedEvent,
  type TaskContractCreatedEvent,
} from "../../src/taskDiscipline/events.ts";

describe("task-discipline events", () => {
  let store: ContractEventStore;

  beforeEach(() => {
    store = new ContractEventStore();
  });

  it("persists TaskContractCreated events with stable ids", () => {
    const event: TaskContractCreatedEvent = {
      id: "evt-001",
      type: "TaskContractCreated",
      taskId: "task-123",
      missionId: "mission-456",
      timestamp: new Date().toISOString(),
      policyRevision: 1,
      contractHash: createHash("sha256").update("test").digest("hex"),
    };

    store.append(event);
    const queried = store.query("mission-456");

    assert.strictEqual(queried.length, 1);
    const evt = queried[0];
    assert.ok(evt);
    assert.strictEqual(evt.id, "evt-001");
    assert.strictEqual(evt.type, "TaskContractCreated");
  });

  it("persists TaskContractAmended events with bumped policy revision", () => {
    const event: TaskContractAmendedEvent = {
      id: "evt-002",
      type: "TaskContractAmended",
      taskId: "task-123",
      missionId: "mission-456",
      timestamp: new Date().toISOString(),
      policyRevision: 2,
      contractHash: createHash("sha256").update("amended").digest("hex"),
      approvedAmendmentIds: ["amend-001"],
    };

    store.append(event);
    const queried = store.query("mission-456");

    assert.strictEqual(queried.length, 1);
    const evt = queried[0] as TaskContractAmendedEvent;
    assert.ok(evt);
    assert.strictEqual(evt.type, "TaskContractAmended");
    assert.strictEqual(evt.policyRevision, 2);
  });

  it("persists ActionDecision events", () => {
    const event: ActionDecisionEvent = {
      id: "evt-003",
      type: "ActionDecision",
      taskId: "task-123",
      timestamp: new Date().toISOString(),
      action: "write /tmp/test.txt",
      decision: "denied",
      reason: "path not in writeRoots",
    };

    store.append(event);
    const queried = store.queryByTask("task-123");

    assert.strictEqual(queried.length, 1);
    const evt = queried[0] as ActionDecisionEvent;
    assert.ok(evt);
    assert.strictEqual(evt.type, "ActionDecision");
    assert.strictEqual(evt.decision, "denied");
  });

  it("persists ScopeExpansionRequested events on denial", () => {
    const event: ScopeExpansionRequestedEvent = {
      id: "evt-004",
      type: "ScopeExpansionRequested",
      taskId: "task-123",
      timestamp: new Date().toISOString(),
      deniedAction: "write /etc/hosts",
      requestedScope: {
        writeRoots: ["/etc"],
      },
      reason: "agent requested access to system config",
    };

    store.append(event);
    const queried = store.queryByTask("task-123");

    assert.strictEqual(queried.length, 1);
    const evt = queried[0] as ScopeExpansionRequestedEvent;
    assert.ok(evt);
    assert.strictEqual(evt.type, "ScopeExpansionRequested");
    assert.strictEqual(evt.deniedAction, "write /etc/hosts");
  });

  it("persists ScopeExpansionResolved events", () => {
    const event: ScopeExpansionResolvedEvent = {
      id: "evt-005",
      type: "ScopeExpansionResolved",
      taskId: "task-123",
      timestamp: new Date().toISOString(),
      requestId: "evt-004",
      resolution: "approved",
      policyRevision: 3,
      reason: "operator approved minimal delta",
    };

    store.append(event);
    const queried = store.queryByTask("task-123");

    assert.strictEqual(queried.length, 1);
    const evt = queried[0] as ScopeExpansionResolvedEvent;
    assert.ok(evt);
    assert.strictEqual(evt.type, "ScopeExpansionResolved");
    assert.strictEqual(evt.resolution, "approved");
  });

  it("queries events by task id across missions", () => {
    const event1: ActionDecisionEvent = {
      id: "evt-006",
      type: "ActionDecision",
      taskId: "task-789",
      missionId: "mission-aaa",
      timestamp: new Date().toISOString(),
      action: "test1",
      decision: "allowed",
    };

    const event2: ActionDecisionEvent = {
      id: "evt-007",
      type: "ActionDecision",
      taskId: "task-789",
      missionId: "mission-bbb",
      timestamp: new Date().toISOString(),
      action: "test2",
      decision: "denied",
    };

    store.append(event1);
    store.append(event2);

    const queried = store.queryByTask("task-789");
    assert.strictEqual(queried.length, 2);
    assert.ok(queried[0]);
    assert.ok(queried[1]);
  });
});

describe("task-discipline amendment flow", () => {
  let contract: TaskContract;

  beforeEach(() => {
    contract = parseContract({
      taskId: "test-task",
      objective: "Test objective",
      mode: "investigation",
      policyRevision: 1,
      readRoots: ["/tmp/read"],
      writeRoots: [],
      allowedHosts: [],
      externalEffects: [],
      acceptanceCriteria: ["Test passes"],
    });
  });

  it("recordDenial returns scope expansion request details", () => {
    const result = recordDenial(contract, "write /etc/hosts", "agent needs system access");

    assert.ok(result.requestedScope);
    assert.strictEqual(result.reason, "agent needs system access");
  });

  it("approveAmendment bumps policy revision", () => {
    const amendment = {
      writeRoots: ["/tmp/write"],
    };

    const amended = approveAmendment(contract, amendment, "amend-001");

    assert.strictEqual(amended.policyRevision, 2);
    assert.deepStrictEqual(amended.approvedAmendmentIds, ["amend-001"]);
    assert.deepStrictEqual(amended.writeRoots, ["/tmp/write"]);
  });

  it("approveAmendment applies minimal delta", () => {
    const amendment = {
      allowedHosts: ["example.com"],
    };

    const amended = approveAmendment(contract, amendment, "amend-002");

    // Only the amended field changes; others remain
    assert.deepStrictEqual(amended.allowedHosts, ["example.com"]);
    assert.deepStrictEqual(amended.readRoots, contract.readRoots);
    assert.strictEqual(amended.policyRevision, 2);
  });

  it("approveAmendment tracks multiple amendments", () => {
    const amendment1 = { writeRoots: ["/tmp/write1"] };
    const amendment2 = { allowedHosts: ["api.example.com"] };

    const amended1 = approveAmendment(contract, amendment1, "amend-001");
    const amended2 = approveAmendment(amended1, amendment2, "amend-002");

    assert.strictEqual(amended2.policyRevision, 3);
    assert.deepStrictEqual(amended2.approvedAmendmentIds, ["amend-001", "amend-002"]);
  });
});
