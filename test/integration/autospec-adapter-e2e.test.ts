import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openManagedAutoSpec } from "../../src/adapters/managedAutoSpec.ts";
import { MissionStore } from "../../src/orchestration/missionStore.ts";
import { JsonlEventStore } from "../../src/platform/eventstore/jsonl.ts";
test("AutoSpec spec registers one durable task, emits events, and cancels through the fenced entry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "autospec-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "mission");
  const owner = { ownerId: "test-owner", fencingToken: 42 };
  const opts = { store, repository: root, owner };
  assert.equal(openManagedAutoSpec(opts, {}), null);
  assert.equal(openManagedAutoSpec(opts, { PI_AUTOSPEC_ENABLED: "true" }), null);
  assert.equal(openManagedAutoSpec(opts, { PI_AUTOSPEC_MANAGED_ENABLED: "true" }), null);
  assert.equal(existsSync(store), false);
  const env = { PI_AUTOSPEC_ENABLED: "1", PI_AUTOSPEC_MANAGED_ENABLED: "1" };
  const managed = openManagedAutoSpec(opts, env);
  assert.ok(managed?.executor);
  const spec = JSON.parse(
    '{"taskId":"TSK-1","missionId":"msn-1","request":"review README","baseSha":"HEAD","idempotencyKey":"key-1"}',
  );
  const submission = { ...spec, owner };
  const handle = await managed.adapter.submit(submission);
  assert.equal(handle.accepted, true);
  const id = handle.externalId;
  await assert.rejects(managed.adapter.observe(id, { ...owner, fencingToken: 43 }), /owner/);
  assert.equal(
    (await managed.adapter.submit({ ...submission, owner: { ...owner, ownerId: "other" } })).accepted,
    false,
  );
  assert.equal((await managed.adapter.submit({ ...submission, request: "changed" })).accepted, false);
  assert.equal((await managed.adapter.observe(id, owner)).state, "queued");
  const staleOwner = { ...owner, fencingToken: 41 };
  const stale = openManagedAutoSpec({ ...opts, owner: staleOwner }, env);
  assert.ok(stale);
  await assert.rejects(stale.adapter.submit({ ...submission, owner: staleOwner }), /conflict/);
  const restart = openManagedAutoSpec(opts, env);
  assert.ok(restart);
  assert.deepEqual(await restart.adapter.submit(submission), handle);
  await Promise.all([managed.adapter.observe(id, owner), restart.adapter.observe(id, owner)]);
  const file = join(store, "orchestration.jsonl");
  const events = readFileSync(file, "utf8");
  assert.match(events, /task\.created/);
  const persisted = await JsonlEventStore.open(file);
  try {
    const tasks = MissionStore.open(persisted).listTasks(id);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.objective, spec.request);
  } finally {
    persisted.close();
  }
  assert.equal((await restart.adapter.cancel(id, { ...owner, fencingToken: 41 }, "stale")).stale, true);
  assert.equal((await restart.adapter.cancel(id, owner, "end run")).cancelled, true);
  assert.equal((await restart.adapter.observe(id, owner)).state, "cancelled");
  assert.match(readFileSync(file, "utf8").slice(events.length), /CANCELED/);
});
