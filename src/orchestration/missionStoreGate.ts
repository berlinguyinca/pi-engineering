/**
 * MissionStore Write Gate
 * 
 * This module provides a runtime guard that prevents new write operations
 * to MissionStore while preserving read-only access for historical queries
 * and DAG reconstruction from Ledger events.
 * 
 * Issue #752: Phase 6 Step 4
 */

import type { MissionStore } from '../orchestration/missionStore.js';

/**
 * Write-gate error thrown when attempting to write to a read-only MissionStore.
 */
export class MissionStoreReadOnlyError extends Error {
  constructor(methodName: string) {
    super(
      `MissionStore.${methodName}() is disabled in read-only mode. ` +
      `New missions and task mutations must flow through the Ledger-backed path. ` +
      `See issue #752 and docs/specs/pi-engineering-missionless-fabric-20261028-v1/PHASE-6-RETIREMENT.md`
    );
    this.name = 'MissionStoreReadOnlyError';
  }
}

/**
 * Write methods that should be gated in MissionStore.
 * These methods create or mutate state and must be disabled for new writes.
 */
export const GATED_WRITE_METHODS = [
  'createMission',
  'transitionMission',
  'updateMission',
  'markOperatorPause',
  'clearOperatorPause',
  'completeMission',
  'failMission',
  'addAcceptanceCriterion',
  'setCriterionStatus',
  'createTask',
  'assignTaskAuthority',
  'assignTaskExecution',
] as const;

/**
 * Read methods that remain accessible in read-only mode.
 * These methods query state or reconstruct DAG from events.
 */
export const READ_ONLY_METHODS = [
  'getMission',
  'listMissions',
  'getTask',
  'listTasks',
  'getCanonicalLifecycle',
  'stateDigest',
  'persistenceDiagnostics',
  'replayEvents',
] as const;

/**
 * Gate a MissionStore instance by wrapping write methods with read-only guards.
 * 
 * @param store - The MissionStore instance to gate
 * @param enableGate - If false, removes existing gate (for testing/migration)
 * @returns The gated store (same instance, methods wrapped)
 */
export function gateMissionStoreWrites(store: MissionStore, enableGate: boolean = true): MissionStore {
  if (!enableGate) {
    // Return unwrapped store (no-op for now; future: remove decorators)
    return store;
  }

  // Wrap each write method with a guard that throws MissionStoreReadOnlyError
  for (const methodName of GATED_WRITE_METHODS) {
    const original = (store as any)[methodName];
    if (typeof original !== 'function') {
      console.warn(`[MissionStore Gate] Method ${methodName} not found on store`);
      continue;
    }

    // Skip if already gated (idempotent)
    if (original.__isGated) {
      continue;
    }

    // Create gated wrapper
    const gated = function(this: MissionStore, ...args: any[]): any {
      throw new MissionStoreReadOnlyError(methodName);
    };

    // Mark as gated for idempotency
    gated.__isGated = true;
    gated.__original = original;

    // Replace method on instance
    Object.defineProperty(store, methodName, {
      value: gated,
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }

  return store;
}

/**
 * Check if a MissionStore is currently gated.
 */
export function isMissionStoreGated(store: MissionStore): boolean {
  const firstMethod = GATED_WRITE_METHODS[0];
  const method = (store as any)[firstMethod];
  return method?.__isGated === true;
}

/**
 * Validate that a MissionStore exposes no public write methods.
 * Used by tests to verify the gate is properly applied.
 */
export function validateReadOnlyStore(store: MissionStore): {
  valid: boolean;
  gatedMethods: string[];
  accessibleReadMethods: string[];
} {
  const gatedMethods: string[] = [];
  const accessibleReadMethods: string[] = [];

  // Check write methods are gated
  for (const methodName of GATED_WRITE_METHODS) {
    const method = (store as any)[methodName];
    if (method?.__isGated === true) {
      gatedMethods.push(methodName);
    }
  }

  // Check read methods are accessible
  for (const methodName of READ_ONLY_METHODS) {
    const method = (store as any)[methodName];
    if (typeof method === 'function' && !method.__isGated) {
      accessibleReadMethods.push(methodName);
    }
  }

  const valid = gatedMethods.length === GATED_WRITE_METHODS.length &&
                accessibleReadMethods.length === READ_ONLY_METHODS.length;

  return { valid, gatedMethods, accessibleReadMethods };
}