import test from 'node:test';
import assert from 'node:assert';
import { MissionStore } from '../../src/orchestration/missionStore.ts';
import {
  gateMissionStoreWrites,
  isMissionStoreGated,
  validateReadOnlyStore,
  MissionStoreReadOnlyError,
  GATED_WRITE_METHODS,
  READ_ONLY_METHODS,
} from '../../src/orchestration/missionStoreGate.ts';

test('MissionStore Gate - write methods are disabled', async (t) => {
  // Create a mock MissionStore instance
  const store = MissionStore.fromEvents([]);

  // Gate the store
  gateMissionStoreWrites(store, true);

  // Verify gate is applied
  assert.strictEqual(isMissionStoreGated(store), true);

  // Test each write method throws MissionStoreReadOnlyError
  for (const methodName of GATED_WRITE_METHODS) {
    await t.test(`${methodName}() throws MissionStoreReadOnlyError`, () => {
      const method = (store as any)[methodName];
      assert.throws(
        () => method.call(store),
        (err: any) => {
          assert(err instanceof MissionStoreReadOnlyError);
          assert(err.message.includes(methodName));
          assert(err.message.includes('read-only mode'));
          assert(err.message.includes('Ledger-backed path'));
          return true;
        }
      );
    });
  }
});

test('MissionStore Gate - read methods remain accessible', async (t) => {
  const store = MissionStore.fromEvents([]);
  gateMissionStoreWrites(store, true);

  // Verify read methods are still accessible (not gated)
  for (const methodName of READ_ONLY_METHODS) {
    await t.test(`${methodName}() is accessible`, () => {
      const method = (store as any)[methodName];
      assert.strictEqual(typeof method, 'function');
      assert.strictEqual(method.__isGated, undefined);
    });
  }
});

test('MissionStore Gate - gate is idempotent', () => {
  const store = MissionStore.fromEvents([]);

  // Apply gate multiple times
  gateMissionStoreWrites(store, true);
  gateMissionStoreWrites(store, true);
  gateMissionStoreWrites(store, true);

  // Gate should still be applied correctly
  assert.strictEqual(isMissionStoreGated(store), true);

  const validation = validateReadOnlyStore(store);
  assert.strictEqual(validation.valid, true);
});

test('MissionStore Gate - validateReadOnlyStore works correctly', () => {
  const store = MissionStore.fromEvents([]);

  // Before gating
  let validation = validateReadOnlyStore(store);
  assert.strictEqual(validation.valid, false);
  assert.strictEqual(validation.gatedMethods.length, 0);

  // After gating
  gateMissionStoreWrites(store, true);
  validation = validateReadOnlyStore(store);
  assert.strictEqual(validation.valid, true);
  assert.strictEqual(validation.gatedMethods.length, GATED_WRITE_METHODS.length);
  assert.strictEqual(validation.accessibleReadMethods.length, READ_ONLY_METHODS.length);
});

test('MissionStore Gate - error message includes helpful context', () => {
  const store = MissionStore.fromEvents([]);
  gateMissionStoreWrites(store, true);

  const method = (store as any).createMission;
  
  try {
    method.call(store);
    assert.fail('Should have thrown MissionStoreReadOnlyError');
  } catch (err: any) {
    assert(err instanceof MissionStoreReadOnlyError);
    assert(err.message.includes('createMission'));
    assert(err.message.includes('read-only mode'));
    assert(err.message.includes('Ledger-backed path'));
    assert(err.message.includes('issue #752'));
    assert(err.message.includes('PHASE-6-RETIREMENT.md'));
  }
});

test('MissionStore Gate - disabled gate returns unwrapped store', () => {
  const store = MissionStore.fromEvents([]);

  // Enable gate
  gateMissionStoreWrites(store, true);
  assert.strictEqual(isMissionStoreGated(store), true);

  // Disable gate (no-op for now, but should not error)
  const unwrapped = gateMissionStoreWrites(store, false);
  assert.strictEqual(unwrapped, store);
});

test('MissionStore Gate - integration with MissionStore read operations', () => {
  const store = MissionStore.fromEvents([]);
  gateMissionStoreWrites(store, true);

  // Read operations should work normally
  const missions = store.listMissions();
  assert(Array.isArray(missions));
  assert.strictEqual(missions.length, 0);

  const tasks = store.listTasks();
  assert(Array.isArray(tasks));
  assert.strictEqual(tasks.length, 0);

  const digest = store.stateDigest();
  assert.strictEqual(typeof digest, 'string');
});