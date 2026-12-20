import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PoolAdmission } from "../../src/adapters/poolAdmission.ts";
import { runDream } from "../../src/blackhole/projectDream.ts";
import { inspectSkill, installExternal } from "../../src/skillpack/vetting.ts";
import { disciplineFromEnv } from "../../src/taskDiscipline/config.ts";
import { TaskDiscipline } from "../../src/taskDiscipline/hook.ts";
import { previewReview, requestReview, resolveReview } from "../../src/taskDiscipline/review.ts";
import { verifyBatch } from "../../src/work/batchProof.ts";
import { dispatchBatch, observeBatch, processRunner } from "../../src/work/ledgerBatch.ts";

function workspace(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "operational-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, "-c", "user.name=Local", "-c", "user.email=local@example.org", ...args], {
    encoding: "utf8",
  });
}

test("verifier refuses policy drift and retains a failed check without leaking detached trees", async (t) => {
  const repo = workspace(t);
  git(repo, "init", "-q");
  writeFileSync(join(repo, "rule.cjs"), "process.stdin.pipe(process.stdout)");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "rule");
  const policy = {
    checks: [
      {
        id: "failed",
        does: "require evidence",
        done: "file exists",
        wrong: "file missing",
        command: [process.execPath, "-e", 'process.exit(require("fs").existsSync("evidence")?0:1)'],
      },
      {
        id: "echo",
        does: "echo",
        done: "same",
        wrong: "changed",
        inputs: ["a"],
        command: [process.execPath, "rule.cjs"],
      },
    ],
  };
  const [handle] = await dispatchBatch({
    repo,
    batch: "audit",
    tasks: [{ id: "doc", task: "Check evidence", owner: "worker" }],
    backend: processRunner(process.execPath, ["--version"]),
    proof: policy,
  });
  await handle!.done;
  const before = git(repo, "worktree", "list", "--porcelain");
  await assert.rejects(verifyBatch(repo, "audit", "doc", { ...policy, retries: 1 }), /differs/);
  const result = await verifyBatch(repo, "audit", "doc", policy);
  assert.deepEqual(result.failed, ["failed"]);
  assert.equal(result.checks[1]?.mismatches, 0);
  assert.equal(result.decision, undefined);
  assert.equal(git(repo, "worktree", "list", "--porcelain"), before);
  const [record] = await observeBatch(repo, "audit");
  assert.equal(record?.proofs.length, 1);
  assert.equal(record?.status, "awaiting-proof");
});
test("lowering a cap neither evicts a live owner nor admits its replacement prematurely", async (t) => {
  const dir = workspace(t);
  const file = join(dir, "pool.jsonl");
  const pool = new PoolAdmission(file);
  await pool.configure({ pi: 1, claude: 0 });
  for (const taskId of ["first", "second"])
    await pool.register({ taskId, role: "implement", worktree: join(dir, taskId) });
  const lease = (await pool.claim("first", "pi", "job")).entry!.lease!;
  await pool.configure({ pi: 0, claude: 1 });
  assert.equal((await pool.heartbeat("first", lease)).accepted, true);
  assert.equal((await pool.claim("second", "pi", "next")).reason, "capacity");
  await pool.finish("first", lease, "success");
  assert.equal((await pool.claim("second", "pi", "next")).reason, "capacity");
  await pool.configure({ pi: 1, claude: 0 });
  assert.equal((await pool.claim("second", "pi", "job")).reason, "identity-reuse");
  assert.equal((await pool.claim("second", "pi", "next")).accepted, true);
  assert.equal((await new PoolAdmission(file).list()).find((e) => e.taskId === "first")?.status, "awaiting-proof");
});
test("a rejected amendment stays rejected across reads and a fresh request can be approved", async (t) => {
  const dir = workspace(t);
  const file = join(dir, "contract.json");
  const log = join(dir, "decisions.jsonl");
  const contract = {
    taskId: "review",
    missionId: "m",
    mode: "implementation",
    objective: "write documentation",
    readRoots: [],
    writeRoots: [],
    externalEffects: [],
    allowedHosts: [],
    acceptanceCriteria: ["verified"],
    policyRevision: 1,
  };
  writeFileSync(file, JSON.stringify(contract));
  const gate = new TaskDiscipline(
    disciplineFromEnv({ PI_TASK_CONTRACT_FILE: file, PI_TASK_DISCIPLINE: "enforce_all" })!,
  );
  const call = { cwd: workspace(t), toolName: "write", input: { path: "manual.md" } };
  const original = gate.check(call)!;
  const first = await requestReview(file, log, original.id, "first");
  await resolveReview(file, log, first.id, first.digest, "rejected");
  assert.throws(() => previewReview(file, log, first.id, first.digest), /resolved/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), contract);
  const second = await requestReview(file, log, gate.check(call)!.id, "revised evidence");
  await resolveReview(file, log, second.id, second.digest, "approved");
  assert.equal(gate.check(call)?.verdict, "allow");
  assert.equal(gate.check({ ...call, input: { path: "unrelated.md" } })?.verdict, "deny");
});
test("memory excludes other repositories and re-proposes a discarded worktree", async (t) => {
  const root = workspace(t);
  git(root, "init", "-q");
  mkdirSync(join(root, ".pi"));
  writeFileSync(join(root, ".pi/dream.json"), JSON.stringify({ files: ["MEMORY.md"], intervalMinutes: 60 }));
  git(root, "add", ".pi");
  git(root, "commit", "-qm", "base");
  const logs = join(root, "sessions");
  mkdirSync(logs);
  function note(name: string, cwd: string) {
    writeFileSync(
      join(logs, `${name}.jsonl`),
      [
        JSON.stringify({ type: "session", cwd }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            timestamp: 123,
            content: [{ type: "text", text: `Decision[policy]: ${name}` }],
          },
        }),
      ].join("\n"),
    );
  }
  const sibling = workspace(t);
  git(sibling, "init", "-q");
  note("foreign", sibling);
  assert.equal((await runDream(root, logs, true)).status, "unchanged");
  note("current", root);
  const first = await runDream(root, logs, true);
  assert.equal(first.status, "proposed");
  const content = readFileSync(join(first.worktree!, "MEMORY.md"), "utf8");
  assert.match(content, /current/);
  assert.doesNotMatch(content, /foreign/);
  git(root, "worktree", "remove", "--force", first.worktree!);
  const next = await runDream(root, logs, true);
  assert.equal(next.status, "proposed");
  assert.notEqual(next.worktree, first.worktree);
  assert.ok(!existsSync(join(root, "MEMORY.md")));
});
test("install preserves existing instructions and refuses changed skill text", (t) => {
  const root = workspace(t);
  const file = join(root, "AGENTS.md");
  writeFileSync(file, "Existing guidance\n");
  const text = "---\nname: guide\ndescription: Explain syntax\n---\nExplain syntax.";
  const digest = inspectSkill(text).digest;
  installExternal(root, text, digest);
  const installed = readFileSync(file, "utf8");
  assert.match(installed, /Existing guidance/);
  assert.throws(() => installExternal(root, `${text} Changed`, digest), /Low/);
  assert.equal(readFileSync(file, "utf8"), installed);
});
