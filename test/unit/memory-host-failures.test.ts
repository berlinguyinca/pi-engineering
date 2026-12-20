import assert from "node:assert/strict";
import test from "node:test";
import * as memory from "../../src/blackhole/memoryProvisioning.ts";

const failure = (name: string): memory.PreflightCheck => ({ name, state: "fail", detail: `${name} failed`, ms: 1 });

test("host operations failures stay visible without sending users to provision memory", () => {
  const report = memory.provisioningReport([failure("fleet_update"), failure("future_check")]);
  assert.equal(report.provisioningGap, false);
  assert.match(report.summary, /fleet_update {2}FAIL/);
  const verdict = memory.explainSentence(report);
  assert.match(verdict.sentence, /fleet_update.*future_check/);
  assert.doesNotMatch(verdict.sentence, /not provisioned|reachable/);
});
test("a host failure cannot mask the provisioning check", () => {
  for (const name of ["client", "config", "credential:project", "credentials:user", "bank:project", "server"]) {
    const report = memory.provisioningReport([failure("fleet_update"), failure(name)]);
    assert.equal(report.provisioningGap, true);
    assert.match(memory.explainSentence(report).sentence, new RegExp(`not provisioned.*${name} failed`));
  }
});
test("preflight limits a real subprocess to its remaining budget", async () => {
  const report = await memory.runProvisioningChecks({
    cli: "node_modules/.bin/tsc",
    timeoutMs: 5000,
    deadlineMs: 1,
    scopes: [],
  });
  assert.equal(report.inconclusive, true, report.summary);
  assert.match(report.summary, /within 1 ms/);
});
