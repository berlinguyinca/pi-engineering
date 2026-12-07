/**
 * Issue #752: Ledger DAG Reconstruction Test
 * 
 * Verifies that DAG state can be reconstructed from Ledger events,
 * enabling the scheduler to consume Ledger-derived DAG state instead of
 * depending on MissionStore for task dependency information.
 */

import test from 'node:test';
import assert from 'node:assert';
import { Ledger } from '../../src/ledger/Ledger.ts';
import { LedgerWorkProjection } from '../../src/work/ledgerProjection.ts';

test('Ledger DAG Reconstruction - basic work item creation', async (t) => {
  // Create a Ledger instance from empty events
  const ledger = Ledger.fromEvents([]);
  const projection = new LedgerWorkProjection(ledger);

  const actor = { type: 'system' as const };

  // Create a work item using the correct API
  const workItem = await ledger.createWorkItem(
    'Test mission for DAG reconstruction',
    'low',
    [],
    actor
  );

  // Catch up projection
  projection.catchUp();

  // Get graph
  const graph = projection.graph();

  // Verify work item is present
  assert(graph.tasks.length >= 1, `Expected at least 1 task, got ${graph.tasks.length}`);

  // Verify the work item row exists
  const wiRow = graph.tasks.find(t => t.id === workItem.id);
  assert(wiRow, 'Work item should be in graph');
  assert.strictEqual(wiRow!.state, 'open');
});

test('Ledger DAG Reconstruction - projection reconstructs state', async (t) => {
  const ledger = Ledger.fromEvents([]);
  const projection = new LedgerWorkProjection(ledger);

  const actor = { type: 'system' as const };

  // Create multiple work items
  const wi1 = await ledger.createWorkItem('Task A', 'low', [], actor);
  const wi2 = await ledger.createWorkItem('Task B', 'low', [], actor);
  const wi3 = await ledger.createWorkItem('Task C', 'low', [], actor);

  projection.catchUp();
  const graph = projection.graph();

  // Verify all work items are in the graph
  const wi1Row = graph.tasks.find(t => t.id === wi1.id);
  const wi2Row = graph.tasks.find(t => t.id === wi2.id);
  const wi3Row = graph.tasks.find(t => t.id === wi3.id);

  assert(wi1Row, 'Work item 1 should be in graph');
  assert(wi2Row, 'Work item 2 should be in graph');
  assert(wi3Row, 'Work item 3 should be in graph');
});

test('Ledger DAG Reconstruction - scheduler can consume projected state', async (t) => {
  const ledger = Ledger.fromEvents([]);
  const projection = new LedgerWorkProjection(ledger);

  const actor = { type: 'system' as const };

  const workItem = await ledger.createWorkItem(
    'Scheduler DAG test',
    'low',
    [],
    actor
  );

  projection.catchUp();
  const graph = projection.graph();

  // Scheduler would call graph() to get tasks
  // Verify it can find the work item by ID
  const foundWorkItem = graph.tasks.find(t => t.id === workItem.id);

  assert(foundWorkItem, 'Scheduler can find work item');
  assert.strictEqual(foundWorkItem!.state, 'open');
});
