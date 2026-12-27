/** `/engineer` continues on the operator's `quota_fallbacks:` models when provider quota runs out, and pauses when none is left. */
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { nextQuotaFallback } from "../../src/runtime/quotaSwitch.ts";
import { CommandVerifier } from "../../src/verify/Verifier.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";
import type { WorkerRequest } from "../../src/workers/WorkerExecutor.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";

const ADD = "export function add(a, b) {\n  return a + b;\n}\n";
const name = (req: WorkerRequest) =>
  req.modelOverride ? `${req.modelOverride.provider}/${req.modelOverride.id}` : "default";

/** The two ways a worker reports exhausted quota: a signal while it runs, or the provider's refusal inside the reply. */
const signalled = (req: WorkerRequest) => {
  req.onActivity?.({ kind: "state", summary: "quota", meaningfulProgress: false, inferenceFailure: "quota" });
  return { status: "failed" as const, summary: "stopped", error: "no-result" };
};
const inReply = () => ({
  status: "failed" as const,
  summary: "Worker returned no worker_result. insufficient_quota: You exceeded your current quota",
  error: "transient:permanent",
});

async function engineer(
  yaml: string,
  outOfQuota: string[],
  refuse: typeof signalled = signalled,
  role = "implementer",
) {
  const fixture = await makeFixtureRepo();
  const agentDir = `${fixture.root}-agent`;
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "engineering.yaml"), yaml);
  const runs: Array<{ role: string; model: string; task: string }> = [];
  const answer = async (req: WorkerRequest) => {
    runs.push({ role: req.role, model: name(req), task: req.task });
    if (req.role === role && outOfQuota.includes(name(req))) return refuse(req);
    if (req.role === "implementer") await writeFile(join(req.cwd, "src", "add.js"), ADD);
    return { status: "completed" as const, summary: "done", details: { findings: [] } };
  };
  const worker = new FakeWorkerExecutor({ scout: answer, implementer: answer, reviewer: answer });
  const rt = await EngineeringRuntime.open({ cwd: fixture.root, agentDir, worker, verifier: new CommandVerifier() });
  try {
    const report = await rt.engineer("add numbers");
    const merged = (await readFile(join(fixture.root, "src", "add.js"), "utf8")) === ADD;
    return { report, merged, runs: runs.filter((run) => run.role === role) };
  } finally {
    await rt.close();
    await rm(agentDir, { recursive: true, force: true });
    await fixture.cleanup();
  }
}

const TWO = "quota_fallbacks:\n  roles:\n    implementer: [gw/b, gw/c]\n";

for (const [how, refuse] of [
  ["a signal", signalled],
  ["a refusal inside the reply", inReply],
] as const) {
  test(`quota reported by ${how}: the listed models are tried in order within the same round`, async () => {
    const { report, merged, runs } = await engineer(TWO, ["default", "gw/b"], refuse);
    assert.deepEqual(
      runs.map((run) => run.model),
      ["default", "gw/b", "gw/c"],
    );
    assert.doesNotMatch(runs[0]!.task, /earlier worker/);
    assert.match(runs[2]!.task, /earlier worker stopped/);
    assert.equal(report.outcome, "promoted");
    assert.equal(report.rounds, 1);
    assert.equal(merged, true);
  });
}

test("when every listed model has run out the work pauses, and no round is used up", async () => {
  const { report, merged, runs } = await engineer(TWO, ["default", "gw/b", "gw/c"]);
  assert.equal(runs.length, 3);
  assert.equal(report.outcome, "paused");
  assert.match(report.paused_reason ?? "", /quota_exhausted.*has run out/);
  assert.equal(merged, false);
});

test("without fallbacks, or with an invalid block, no model is switched and the reason is reported", async () => {
  const none = await engineer("", ["default"]);
  assert.equal(none.runs.length, 1);
  assert.match(none.report.paused_reason ?? "", /no quota_fallbacks configured for role implementer/);
  const invalid = await engineer("quota_fallbacks:\n  roles:\n    implementer: gw/b\n", ["default"]);
  assert.equal(invalid.runs.length, 1);
  assert.match(invalid.report.paused_reason ?? "", /quota_fallbacks is invalid/);
});

test("a role without its own list uses the default list", async () => {
  const { report, runs } = await engineer("quota_fallbacks:\n  default: [gw/z]\n", ["default"], signalled, "reviewer");
  assert.deepEqual(
    runs.map((run) => run.model),
    ["default", "gw/z"],
  );
  assert.equal(report.outcome, "promoted");
});

test("with a registry, plain ids resolve, and an unknown id switches nothing", async () => {
  const fixture = await makeFixtureRepo();
  const ask = async (yaml: string, exhausted: string[] = []) => {
    await writeFile(join(fixture.root, "engineering.yaml"), yaml);
    const registry = [
      { provider: "gw", id: "b" },
      { provider: "gw", id: "org/c" },
    ];
    return nextQuotaFallback({ agentDir: fixture.root, cwd: fixture.root, role: "scout", exhausted, registry });
  };
  try {
    assert.deepEqual(await ask("quota_fallbacks:\n  default: [b, org/c]\n"), { model: { provider: "gw", id: "b" } });
    assert.deepEqual(await ask("quota_fallbacks:\n  default: [b, org/c]\n", ["b"]), {
      model: { provider: "gw", id: "org/c" },
    });
    const unknown = await ask("quota_fallbacks:\n  default: [b, gw/missing]\n");
    assert.match("reason" in unknown ? unknown.reason : "", /invalid/);
  } finally {
    await fixture.cleanup();
  }
});
