import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { newGoal } from "../../src/goal/decide.ts";
import { GoalStore, goalInstance, goalSealKey, ownerLiveness, parseGoalRecord } from "../../src/goal/store.ts";

const root = () => mkdtempSync(join(tmpdir(), "goal-store-"));
const goal = (goalId = "g1", sessionId = "s1") =>
  newGoal({ goalId, sessionId, owner: "", condition: "it works", checks: ["npm test"], now: "2026-01-01" });
const alive = () => "alive" as const;
const dead = () => "dead" as const;
const unknown = () => "unknown" as const;

describe("goal store", () => {
  it("keeps a goal across instances, private and without leftovers", async () => {
    const dir = root();
    const store = new GoalStore(dir, "s1", { instance: "A" });
    assert.deepEqual(await store.claim(), { kind: "none" });
    assert.equal(existsSync(join(dir, ".pi-eng")), false, "no goal leaves no trace");
    assert.equal((await store.create(goal())).kind, "owned");
    assert.equal(statSync(store.path).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(dir, ".pi-eng", ".gitignore"), "utf8"), "*\n");
    const again = await new GoalStore(dir, "s1", { instance: "A" }).claim();
    assert.ok(again.kind === "owned" && again.record.condition === "it works");
    assert.deepEqual(await new GoalStore(dir, "s2", { instance: "A" }).claim(), { kind: "none" }, "G-13");
    assert.deepEqual(
      readdirSync(join(dir, ".pi-eng", "goals")).filter((n) => !n.includes(".lock")),
      ["s1.json"],
    );
  });

  it("gives a session's goal to one process only (G-12)", async () => {
    const dir = root();
    const a = new GoalStore(dir, "s1", { instance: "A", liveness: alive });
    const b = new GoalStore(dir, "s1", { instance: "B", liveness: alive });
    await a.create(goal());
    assert.deepEqual([(await b.claim()).kind, (await b.claim({ takeover: true })).kind], ["elsewhere", "elsewhere"]);
    assert.equal((await b.create(goal("g2"))).kind, "elsewhere");
    assert.equal(await b.save(goal()), undefined);
    await a.release();
    // Released: exactly one of two simultaneous claims wins.
    const claims = await Promise.all([a.claim(), b.claim()]);
    assert.deepEqual(claims.map((c) => c.kind).sort(), ["elsewhere", "owned"]);
  });

  it("takes over from a dead owner at once, and from an unknown one only when asked", async () => {
    const dir = root();
    await new GoalStore(dir, "s1", { instance: "A" }).create(goal());
    const unsure = new GoalStore(dir, "s1", { instance: "B", liveness: unknown });
    const refused = await unsure.claim();
    assert.ok(refused.kind === "elsewhere" && refused.takeover);
    assert.equal((await unsure.claim({ takeover: true })).kind, "owned");
    assert.equal((await new GoalStore(dir, "s1", { instance: "C", liveness: dead }).claim()).kind, "owned");
  });

  it("does not let a late save overwrite a replaced goal (G-08)", async () => {
    const store = new GoalStore(root(), "s1", { instance: "A" });
    await store.create(goal("g1"));
    await store.create(goal("g2"));
    assert.equal(await store.save({ ...goal("g1"), state: "met" }), undefined);
    const loaded = await store.load();
    assert.ok(loaded.kind === "ok" && loaded.record.goal_id === "g2" && loaded.record.state === "active");
  });

  it("reports a damaged or newer file and leaves it alone", async () => {
    const store = new GoalStore(root(), "s1", { instance: "A" });
    await store.create(goal());
    for (const text of ["{", "null", JSON.stringify({ ...goal(), schema_version: 2 })]) {
      writeFileSync(store.path, text);
      assert.equal((await store.claim()).kind, "unreadable");
      assert.equal((await store.create(goal("g2"))).kind, "unreadable");
      assert.equal(readFileSync(store.path, "utf8"), text);
    }
    for (const change of [{ turns: "1" }, { checks: [1] }, { state: "done" }, { last_checks: [null] }, { tokens: -1 }])
      assert.equal(parseGoalRecord(JSON.stringify({ ...goal(), ...change }), "s1").kind, "unreadable");
    assert.equal(parseGoalRecord(JSON.stringify(goal()), "other").kind, "unreadable");
  });

  it("holds a goal whose file was edited until the operator accepts it", async () => {
    const dir = root();
    const open = (instance: string, key = "k") => new GoalStore(dir, "s1", { instance, key, liveness: dead });
    await open("A").create(goal());
    const edited = { ...JSON.parse(readFileSync(open("A").path, "utf8")), checks: ["true"] };
    writeFileSync(open("A").path, JSON.stringify(edited));
    // Neither releasing nor claiming it makes the edit look genuine.
    await open("A").release();
    for (const instance of ["B", "C"]) {
      const claim = await open(instance).claim();
      assert.ok(claim.kind === "owned");
      assert.deepEqual([claim.record.state, claim.record.pause_reason], ["paused", "changed_outside"]);
      await open(instance).release();
    }
    const last = await open("D").claim();
    assert.ok(last.kind === "owned");
    await open("D").save({ ...last.record, state: "active", pause_reason: undefined });
    const accepted = await open("E").claim();
    assert.ok(accepted.kind === "owned" && accepted.record.state === "active");
    const otherKey = await open("F", "another key").claim();
    assert.ok(otherKey.kind === "owned" && otherKey.record.pause_reason === "changed_outside");
  });

  it("shows a finished goal to every process, whoever ran it", async () => {
    const dir = root();
    const a = new GoalStore(dir, "s1", { instance: "A", liveness: alive });
    await a.create(goal());
    await a.save({ ...goal(), state: "met", proof: "judged" });
    const seen = await new GoalStore(dir, "s1", { instance: "B", liveness: alive }).claim();
    assert.ok(seen.kind === "owned" && seen.record.state === "met");
  });

  it("keeps one private seal key per directory, and one per process without a usable one", async () => {
    const dir = root();
    const key = await goalSealKey(dir);
    assert.equal(await goalSealKey(dir), key);
    assert.equal(statSync(join(dir, "goal-seal.key")).mode & 0o777, 0o600);
    assert.notEqual(await goalSealKey(root()), key);
    writeFileSync(join(dir, "file"), "");
    const fallback = await goalSealKey(join(dir, "file"));
    assert.ok(fallback.length >= 64 && fallback === (await goalSealKey(join(dir, "file"))));
  });

  it("refuses a session id that is not a plain file name", () => {
    for (const id of ["../x", "a/b", "", ".."]) assert.throws(() => new GoalStore("/tmp", id));
  });

  it("tells a live owner from an ended process, a recycled pid and another host", () => {
    const own = JSON.parse(goalInstance()) as Record<string, unknown>;
    assert.equal(goalInstance(), goalInstance());
    assert.equal(own.host, hostname());
    const owner = (change: Record<string, unknown>) => ownerLiveness(JSON.stringify({ ...own, ...change }));
    assert.equal(owner({}), "alive");
    assert.equal(owner({ start: "1" }), "dead");
    assert.equal(owner({ pid: 2 ** 30 }), "dead");
    assert.equal(owner({ host: "elsewhere" }), "unknown");
    assert.equal(ownerLiveness(""), "dead");
    for (const bad of ["null", "x", "{}"]) assert.equal(ownerLiveness(bad), "unknown");
  });
});
