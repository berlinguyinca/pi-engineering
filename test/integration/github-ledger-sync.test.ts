import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LedgerGithubStore } from "../../src/github/ledgerStore.ts";
import { linkPullRequest } from "../../src/github/prLinks.ts";
import { type GithubSyncCliDeps, runGithubSyncCli } from "../../src/github/syncCli.ts";
import { linkIdFor } from "../../src/github/types.ts";
import { Ledger } from "../../src/ledger/Ledger.ts";
import { acquireFileLock } from "../../src/ledger/fileLock.ts";
import { MissionStore } from "../../src/orchestration/missionStore.ts";
import { JsonlEventStore } from "../../src/platform/eventstore/jsonl.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";
import { FakeGithubClient } from "../support/fakeGithubClient.ts";

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const PR = "github.com/acme/widgets#30";
const prRef = { host: "github.com", owner: "acme", repo: "widgets", number: 30, kind: "pr" as const };

function github(headSha: string) {
  const client = new FakeGithubClient();
  client.put(PR, { title: "PR", state: "open", pr: { state: "open", headSha, body: "" } });
  return client;
}

function agentDir() {
  const dir = mkdtempSync(join(tmpdir(), "gh-sync-"));
  writeFileSync(
    join(dir, "engineering.yaml"),
    'github:\n  enabled: true\n  rereview_command: ["/usr/bin/review-it"]\n',
  );
  return dir;
}

async function sync(store: string, deps: GithubSyncCliDeps, args: string[] = []) {
  let out = "";
  let err = "";
  const code = await runGithubSyncCli(
    ["sync", "--store", store, ...args],
    { PI_CODING_AGENT_DIR: agentDir() },
    {
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
    },
    { quorum: null, rereview: null, ...deps },
  );
  return { code, err, report: out ? JSON.parse(out) : undefined };
}

test("a PR linked by an open session is synced by the CLI, and the session sees the result", async () => {
  const fixture = await makeFixtureRepo();
  const rt = await EngineeringRuntime.open({ cwd: fixture.root, worker: new FakeWorkerExecutor({}) });
  try {
    const store = join(fixture.root, ".pi-eng");
    const [link] = await linkPullRequest(github(SHA1), rt.githubRecords(), {
      missionId: "WI-1",
      prRef,
      subjects: [{ kind: "task", id: "WI-1" }],
    });
    assert.ok(link, "work that is not a mission can hold a link");

    const commands: string[][] = [];
    const run = async (argv: string[]) => {
      commands.push(argv);
      assert.match(readFileSync(join(store, "ledger.jsonl"), "utf8"), /"dispatch":"inflight"/, "marked before it runs");
      return true;
    };
    const first = await sync(store, { client: github(SHA2), run });
    assert.equal(first.code, 0, first.err);
    assert.equal(first.report.corrections, 1);
    assert.equal(first.report.staleSignals, 1);
    assert.deepEqual(
      first.report.rereviews.map((r: { dispatch: string }) => r.dispatch),
      ["ok"],
    );

    const second = await sync(store, { client: github(SHA2), run }, ["--work", "WI-1"]);
    assert.equal(second.report.rereviews.length, 0);
    assert.equal(commands.length, 1, "the re-review command runs once per new head");

    await rt.ledger.refresh();
    assert.equal(rt.githubRecords().getGithubLink(link.linkId)?.observed.headSha, SHA2);
  } finally {
    await rt.close();
    await fixture.cleanup();
  }
});

test("a sync does nothing while another one runs, and says so when there is no ledger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gh-ledger-"));
  const missing = await sync(dir, { client: github(SHA1) });
  assert.equal(missing.code, 1);
  assert.match(missing.err, /no ledger\.jsonl in/);

  const ledger = await Ledger.create(join(dir, "ledger.jsonl"));
  await linkPullRequest(github(SHA1), new LedgerGithubStore(ledger), {
    missionId: "WI-1",
    prRef,
    subjects: [{ kind: "task", id: "WI-1" }],
  });
  const lock = await acquireFileLock(join(dir, "github-sync.lock"));
  assert.deepEqual((await sync(dir, { client: github(SHA2) })).report, { result: "busy" });
  lock.release();
  assert.equal((await sync(dir, { client: github(SHA2), run: async () => true })).report.corrections, 1);
});

test("a link that cannot be written is reported, not assumed", async () => {
  const ledger = Ledger.fromEvents([]);
  const store = new LedgerGithubStore(ledger);
  const emit = ledger.emitEvent;
  ledger.emitEvent = async () => {
    throw new Error("disk full");
  };
  const input = { missionId: "WI-1", prRef, subjects: [{ kind: "task" as const, id: "WI-1" }] };
  await assert.rejects(linkPullRequest(github(SHA1), store, input), /disk full/);
  assert.deepEqual(store.listGithubLinks(), []);
  ledger.emitEvent = emit;
  assert.equal((await linkPullRequest(github(SHA1), store, input)).length, 1);
  assert.equal(new LedgerGithubStore(ledger).listGithubLinks().length, 1);
});

test("the PR links of old missions can still be read", async () => {
  const backend = JsonlEventStore.inMemory();
  const mission = MissionStore.open(backend).createMission({
    title: "old",
    goal: "g",
    user_request: "g",
    repository: ".",
    base_ref: "main",
    risk_profile: "low",
    workflow_class: "engineering",
  });
  const id = mission.mission_id;
  const subject = { kind: "task" as const, id: "t1" };
  const target = `pr:${PR}`;
  const linkId = linkIdFor(id, subject, target);
  const link = { linkId, missionId: id, subject, target, targetKind: "pr", observed: {}, status: "active" };
  const event = (type: string, payload: object) =>
    backend.append({
      event_id: `EV-${type}`,
      type,
      timestamp: "2026-10-23T00:00:00.000Z",
      mission_id: id,
      payload,
    } as never);
  await event("github.link_recorded", { link });
  await event("github.link_corrected", { linkId, patch: { observed: { headSha: SHA2 } } });
  await event("github.gate_decided", { gate: { target } });
  const [old] = MissionStore.open(backend).listGithubLinks(id);
  assert.equal(old?.observed.headSha, SHA2);
});
