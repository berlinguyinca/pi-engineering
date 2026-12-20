import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Ledger } from "../../src/ledger/Ledger.ts";
import { LedgerRunExecutor } from "../../src/work/ledgerRunExecutor.ts";
test("repository gate checks live worktree files, limits and real ledger dispatch", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);
  mkdirSync(join(dir, ".pi"));
  mkdirSync(join(dir, "src"));
  const cfg = join(dir, ".pi/architecture.yaml");
  writeFileSync(cfg, 'maxBytes: 128\ndirectories: {src: 1}\nforbidden: ["eval("]\n');
  const run = () =>
    spawnSync(process.execPath, [resolve("scripts/engineering-gate.ts")], { cwd: dir, encoding: "utf8" });
  writeFileSync(join(dir, "src/a"), "ok");
  assert.equal(run().stdout, "CLEAR\n");
  writeFileSync(join(dir, "src/b"), "eval(".repeat(30));
  const r = run();
  assert.equal(r.stdout, "WAIT\n");
  assert.notEqual(r.status, 0);
  for (const line of [/maxBytes.*src\/b.*128/, /directories.*src\/b.*1/, /forbidden.*src\/b.*eval/])
    assert.match(r.stderr, line);
  const ledger = await Ledger.create(join(dir, "ledger.jsonl"));
  const executor = new LedgerRunExecutor({ ledger });
  await assert.rejects(
    executor.dispatch({
      taskId: "t",
      runId: "r",
      payload: { task: "work", cwd: dir, intake: { minutes: 150 } },
      backend: "agent",
      isolation: "none",
      risk: "low",
      authority: { actor: { kind: "system", id: "test" }, generation: 1 },
    }),
    /WAIT.*120/s,
  );
  assert.equal(executor.listActive().length, 0);
  writeFileSync(cfg, "maxByets: 1");
  assert.equal(run().stdout, "WAIT\n");
});
test("live builder checks its own root and keeps the launch policy through completion", async (t) => {
  const { beginGate } = await import("../../src/intake/gate.ts");
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);
  mkdirSync(join(dir, ".pi"));
  const policy = join(dir, ".pi/architecture.yaml");
  writeFileSync(policy, "requireIntake: true\nforbidden: ['debug(']\n");
  assert.throws(() => beginGate(dir, "implementer"), /intake/);
  writeFileSync(
    join(dir, ".pi/intake.yaml"),
    "minutes: 10\ngoals: fast\nacceptance: tests\nboundaries: src\nalternatives: none\nassumptions: Linux",
  );
  const gate = beginGate(dir, "implementer");
  assert.equal(gate.intake?.minutes, 10);
  execFileSync(process.execPath, ["-e", "require('fs').writeFileSync('file','debug(')"], { cwd: dir });
  rmSync(policy);
  assert.throws(() => gate.finish(), /forbidden.*file/);
});
