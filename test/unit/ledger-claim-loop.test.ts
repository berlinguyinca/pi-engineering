/**
 * Replays the loop seen in real sessions: the model recorded a claim, took the result for a
 * failure, and re-submitted the identical call until the tool-call guard refused it (23 of 85
 * ledger_claim calls). The result must read as done, a repeat must say it is already recorded
 * (with the id), and the guard's refusal must quote the real result.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ArtifactStore } from "../../src/artifacts/ArtifactStore.ts";
import { ToolCallGuard } from "../../src/guard/toolCallGuard.ts";
import { Ledger } from "../../src/ledger/Ledger.ts";
import { buildCoreTools } from "../../src/tools/coreTools.ts";

type Exec = (
  id: string,
  p: Record<string, unknown>,
  s: undefined,
  u: undefined,
  c: { cwd: string },
) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>;

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "pi-eng-claim-loop-"));
  const ledger = await Ledger.create(join(dir, "ledger.jsonl"));
  const artifacts = await ArtifactStore.create(join(dir, "artifacts"));
  const tools = buildCoreTools(() => ({
    ledger: ledger as never,
    artifacts: artifacts as never,
    broker: null as never,
    currentWorkItemId: () => null,
    actor: () => ({ type: "system" }),
  }));
  const claim = tools.find((t) => t.name === "ledger_claim")!.execute as unknown as Exec;
  const evidence = tools.find((t) => t.name === "ledger_evidence")!.execute as unknown as Exec;
  return {
    dir,
    ledger,
    claim: (p: Record<string, unknown>) => claim("c", p, undefined, undefined, { cwd: "/x" }),
    evidence: (p: Record<string, unknown>) => evidence("e", p, undefined, undefined, { cwd: "/x" }),
  };
}

test("success reads as done and no longer ends in failure-sounding text", async () => {
  const { dir, claim } = await setup();
  try {
    const result = await claim({ kind: "finding", claim: "the cache key ignores the locale" });
    const text = result.content[0]!.text;
    assert.match(text, /^Recorded finding \S+ \(status open\)\. Done; do not call ledger_claim again for this claim\./);
    assert.doesNotMatch(text, /No recorded machine evidence/);
    assert.match(text, /stored as an unverified claim/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an identical re-submit is answered 'already recorded' with the same id and adds no entity", async () => {
  const { dir, ledger, claim } = await setup();
  try {
    const args = { kind: "hypothesis", claim: "retries mask the real failure" };
    const first = await claim(args);
    const again = await claim(args);
    const id = String(first.details.id);
    assert.match(again.content[0]!.text, new RegExp(`^Already recorded as ${id} `));
    assert.match(again.content[0]!.text, /do not call ledger_claim with it again/);
    assert.equal(again.details.duplicate, true);
    assert.equal(ledger.listEntities("hypothesis").length, 1);
    // A different claim, or the same claim with new evidence, is still recorded.
    await claim({ kind: "hypothesis", claim: "a different claim" });
    assert.equal(ledger.listEntities("hypothesis").length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a claim whose earlier entity was resolved is recorded again, not swallowed as a duplicate", async () => {
  // Regression (review of #787): a fixed finding that comes back must re-enter the ledger as open.
  const { dir, ledger, claim } = await setup();
  try {
    const args = { kind: "finding", claim: "the cache key ignores the locale" };
    const first = await claim(args);
    const id = String(first.details.id);
    await ledger.updateEntityStatus(id, "resolved" as never, null, { type: "system" } as never);
    const again = await claim(args);
    assert.match(again.content[0]!.text, /^Recorded finding /);
    assert.notEqual(String(again.details.id), id);
    assert.equal(again.details.duplicate, undefined);
    const findings = ledger.listEntities("finding");
    assert.equal(findings.length, 2);
    assert.deepEqual(findings.map((f) => f.status).sort(), ["open", "resolved"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the same claim with evidence added is recorded, not swallowed as a duplicate", async () => {
  const { dir, ledger, claim, evidence } = await setup();
  try {
    await claim({ kind: "fact", claim: "the build exits non-zero" });
    const ev = await evidence({ command: "npm run build", output: "error TS2304\n", exit_code: 2 });
    const id = String(ev.details.id);
    const cited = await claim({ kind: "fact", claim: "the build exits non-zero", evidence: id });
    assert.match(cited.content[0]!.text, /^Recorded fact /);
    assert.match(cited.content[0]!.text, /Evidence reference resolved/);
    assert.equal(ledger.listEntities("fact").length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("replay: after the guard limit, the refusal quotes the recorded id instead of only refusing", async () => {
  const { dir, claim } = await setup();
  try {
    const guard = new ToolCallGuard({
      enabled: true,
      maxIdenticalConsecutive: 3,
      testCommandTimeoutSec: 60,
      terminateAfterRepeatedBlocks: 0,
      identicalResultBlockAfter: 0,
    });
    const args = { kind: "finding", claim: "stale lock file blocks the second run" };
    let recordedId = "";
    let blocked: string | undefined;
    for (let call = 1; call <= 5; call++) {
      const verdict = guard.onToolCall("ledger_claim", { ...args });
      if (verdict) {
        blocked = verdict.reason;
        guard.onToolResult("ledger_claim", { ...args }, true, verdict.reason);
        continue;
      }
      const result = await claim(args);
      if (call === 1) recordedId = String(result.details.id);
      guard.onToolResult("ledger_claim", { ...args }, false, result.content[0]!.text);
    }
    assert.ok(blocked, "the guard still stops a runaway loop");
    assert.match(blocked, /already returned: "Already recorded as /);
    assert.ok(blocked.includes(recordedId), "the refusal carries the recorded id");
    assert.doesNotMatch(blocked, /already returned: "Blocked/, "a block never quotes an earlier block");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
