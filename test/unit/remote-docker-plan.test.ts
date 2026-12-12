import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBundle } from "../../src/remoteDocker/bundle.ts";
import { parseClustersConfig } from "../../src/remoteDocker/config.ts";
import {
  type RunPlan,
  innerScript,
  jobScript,
  pruneCommand,
  sbatchArgs,
  sbatchCommand,
  selectNodes,
  shq,
  slurmTime,
} from "../../src/remoteDocker/plan.ts";
import { expandRemotePath } from "../../src/remoteDocker/remote.ts";
import { effectiveResources, parsePoll, pollCommand, waitAndReport } from "../../src/remoteDocker/run.ts";
import { RUN_ID_RE, newRunId } from "../../src/remoteDocker/state.ts";

const whiteale = parseClustersConfig(undefined).clusters.whiteale!;
const SINFO_NO_DOCKER = "kvm-node-1|g7\nkvm-node-3|g7\nkvm-node-9|bigmem\n";

function plan(over: Partial<RunPlan> = {}): RunPlan {
  return {
    runId: "rd-20261209100000-ab12",
    cluster: whiteale,
    selection: selectNodes(whiteale, SINFO_NO_DOCKER),
    resources: { cpus: 4, mem: "8G", time: "1h" },
    remoteDir: "/mnt/beegfs/home/u/pe-remote-docker/runs/rd-20261209100000-ab12",
    bundleRef: "refs/pe-remote-docker/rd-20261209100000-ab12",
    commit: "0123456789abcdef",
    repo: { dockerfile: "Dockerfile", context: ".", test: "echo $((6*7))", buildArgs: { A: "it's" } },
    wpciDockerRun: "/mnt/beegfs/home/u/pe-remote-docker/tools/woodpecker-slurm/bin/wpci-docker-run",
    ...over,
  };
}

test("node selection: configured nodelist when no node has the docker feature", () => {
  assert.deepEqual(selectNodes(whiteale, SINFO_NO_DOCKER), { kind: "nodelist", nodelist: "kvm-node-3" });
});

test("node selection: --constraint=wpci-docker as soon as any node carries the feature", () => {
  assert.deepEqual(selectNodes(whiteale, "kvm-node-3|g7,wpci-docker\nkvm-node-4|g7\n"), {
    kind: "constraint",
    feature: "wpci-docker",
  });
  assert.deepEqual(selectNodes(whiteale, "kvm-node-4|wpci-docker*\n"), { kind: "constraint", feature: "wpci-docker" });
  // a different feature that merely contains the word does not count (plain `docker` is not the CI feature)
  for (const other of ["docker", "wpci-dockerless", "g7,docker"])
    assert.deepEqual(selectNodes(whiteale, `kvm-node-4|${other}\n`), { kind: "nodelist", nodelist: "kvm-node-3" });
});

test("node selection: error when neither feature nor nodelist exists (futurama defaults)", () => {
  const futurama = parseClustersConfig(undefined).clusters.futurama!;
  assert.throws(() => selectNodes(futurama, "n1|x\n"), /no node reports Slurm feature `wpci-docker` and no `nodelist`/);
});

test("sbatch line carries --mem, --cpus-per-task, --time, reservation and nodelist", () => {
  const line = sbatchCommand(plan());
  for (const part of [
    "sbatch --parsable",
    "--partition=compute",
    "--reservation=whiteale-ci-share",
    "--nodelist=kvm-node-3",
    "--cpus-per-task=4",
    "--mem=8G",
    "--time=01:00:00",
  ]) {
    assert.ok(line.includes(part), `${part} in ${line}`);
  }
  assert.ok(line.endsWith("/job.sh"));
});

test("sbatch line uses --constraint when selection says so, and always --mem", () => {
  const p = plan({
    selection: { kind: "constraint", feature: "docker" },
    resources: { cpus: 2, mem: "512M", time: "30m" },
  });
  const args = sbatchArgs(p);
  assert.ok(args.includes("--constraint=docker"));
  assert.ok(!args.some((a) => a.startsWith("--nodelist")));
  // docker nodes outside the CI reservation must stay reachable
  assert.ok(!args.some((a) => a.startsWith("--reservation")));
  assert.ok(args.includes("--mem=512M") && args.includes("--time=00:30:00"));
});

test("slurmTime", () => {
  assert.equal(slurmTime("1h"), "01:00:00");
  assert.equal(slurmTime("90m"), "01:30:00");
  assert.equal(slurmTime("2d"), "2-00:00:00");
  assert.equal(slurmTime("90s"), "00:02:00");
  assert.equal(slurmTime("45"), "45");
  assert.equal(slurmTime("01:30:00"), "01:30:00");
});

test("resources: flags beat repo config beat cluster defaults", () => {
  const repo = { dockerfile: "Dockerfile", context: ".", buildArgs: {}, mem: "12G", cpus: 6 };
  assert.deepEqual(effectiveResources(whiteale, repo, {}), { cpus: 6, mem: "12G", time: "1h" });
  assert.deepEqual(effectiveResources(whiteale, repo, { cpus: "2", mem: "1G", time: "10m" }), {
    cpus: 2,
    mem: "1G",
    time: "10m",
  });
  assert.throws(() => effectiveResources(whiteale, repo, { mem: "" }), /mem/);
  // whiteale allocates whole cores (ThreadsPerCore=2): odd requests round up, job 13603 failed on --cpus 1.
  assert.equal(effectiveResources(whiteale, repo, { cpus: "1" }).cpus, 2);
  assert.equal(effectiveResources(whiteale, repo, { cpus: "3" }).cpus, 4);
  assert.equal(effectiveResources({ ...whiteale, threadsPerCore: 1 }, repo, { cpus: "3" }).cpus, 3);
});

test("shq round-trips through a real shell", () => {
  for (const v of ["plain", "it's", 'a "b" $HOME `x`', "line1\nline2"]) {
    const out = execFileSync("bash", ["-c", `printf %s ${shq(v)}`]).toString();
    assert.equal(out, v);
  }
});

test("generated scripts are valid bash and carry the build/test commands", () => {
  const p = plan();
  for (const [name, text] of [
    ["job", jobScript(p)],
    ["inner", innerScript(p)],
  ] as const) {
    const r = spawnSync("bash", ["-n"], { input: text });
    assert.equal(r.status, 0, `${name}.sh: ${r.stderr}`);
  }
  const inner = innerScript(p);
  assert.match(inner, /docker build -t "\$IMG" -f 'Dockerfile' --build-arg 'A=it'\\''s' '\.'/);
  assert.match(inner, /docker run --rm --entrypoint '' "\$IMG" sh -c 'echo \$\(\(6\*7\)\)'/);
  const job = jobScript(p);
  assert.match(
    job,
    /'\/mnt\/beegfs\/home\/u\/pe-remote-docker\/tools\/woodpecker-slurm\/bin\/wpci-docker-run' -- bash "\$RUN_DIR\/inner\.sh" "\$SCRATCH\/src" "\$RUN_DIR"/,
  );
  assert.match(
    job,
    /trap 'rm -rf "\$SCRATCH" 2>\/dev\/null; \[ -e "\$SCRATCH" \] && echo "\[pe-remote-docker\] warning/,
  );
  assert.match(job, /result\.json/);
});

test("build-only plan has no docker run; cluster file is forwarded to wpci-docker-run", () => {
  const p = plan({ repo: { dockerfile: "Dockerfile", context: ".", buildArgs: {} }, clusterFile: "/x/cluster.env" });
  assert.ok(!innerScript(p).includes("docker run"));
  assert.match(jobScript(p), /wpci-docker-run' --cluster-file '\/x\/cluster\.env' -- bash/);
});

test("result.json writer produces valid JSON (run with fake kv input, no docker)", () => {
  // Execute only the tail of job.sh (kvget/jstr/jnum + printf) against a hand-made inner.kv.
  const dir = mkdtempSync(join(tmpdir(), "pe-rd-job-"));
  writeFileSync(join(dir, "inner.kv"), "buildSeconds=12\nimageId=sha256:abc\ntestSeconds=3\nphase=test\n");
  const text = jobScript(plan({ remoteDir: dir }));
  const tail = text.slice(text.indexOf("kvget()"));
  const script = `RUN_DIR=${shq(dir)}; RUN_ID=rd-x; RC=7; PHASE=daemon; J0=$(date +%s)\n${tail.replace(/\nexit "\$RC"\n$/, "\n")}`;
  const r = spawnSync("bash", ["-c", script]);
  assert.equal(r.status, 0, r.stderr.toString());
  const result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  assert.equal(result.exitCode, 7);
  assert.equal(result.outcome, "failed_test");
  assert.equal(result.imageId, "sha256:abc");
  assert.equal(result.buildSeconds, 12);
  assert.equal(result.testSeconds, 3);
});

test("poll command parsing", () => {
  const out = Buffer.from(
    "SQ:RUNNING\nSQN:kvm-node-3\nSACCT:RUNNING|0:0|kvm-node-3\nRESULT:no\n---LOG\nline 1\nline 2\n",
  );
  const p = parsePoll(out);
  assert.equal(p.squeueState, "RUNNING");
  assert.equal(p.squeueNode, "kvm-node-3");
  assert.equal(p.sacct, "RUNNING|0:0|kvm-node-3");
  assert.equal(p.hasResult, false);
  assert.equal(p.log.toString(), "line 1\nline 2\n");
  assert.ok(pollCommand("123", "/d", 10).includes("tail -c +11 '/d'/job.log"));
});

test("run ids", () => {
  assert.match(newRunId(new Date("2026-12-09T10:00:00Z")), RUN_ID_RE);
});

test("bundle: clean tree bundles HEAD; dirty tree (tracked edit + untracked file) bundles a snapshot commit; stash and index untouched", () => {
  const repo = mkdtempSync(join(tmpdir(), "pe-rd-bundle-"));
  const g = (...a: string[]) =>
    execFileSync("git", ["-C", repo, ...a], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    })
      .toString()
      .trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(repo, "answer.txt"), "41\n");
  g("add", ".");
  g("commit", "-q", "-m", "init");
  const out = mkdtempSync(join(tmpdir(), "pe-rd-out-"));
  return createBundle(repo, "rd-20261209100000-aaaa", join(out, "clean.bundle")).then(async (clean) => {
    assert.equal(clean.dirty, false);
    assert.equal(clean.commit, clean.head);
    writeFileSync(join(repo, "answer.txt"), "42\n");
    writeFileSync(join(repo, "new.txt"), "untracked\n");
    const dirty = await createBundle(repo, "rd-20261209100000-bbbb", join(out, "dirty.bundle"));
    assert.equal(dirty.dirty, true);
    assert.notEqual(dirty.commit, dirty.head);
    // the bundle really holds the working-tree content
    const clone = mkdtempSync(join(tmpdir(), "pe-rd-clone-"));
    execFileSync("git", ["init", "-q", clone]);
    execFileSync("git", ["-C", clone, "fetch", "-q", join(out, "dirty.bundle"), dirty.ref]);
    execFileSync("git", ["-C", clone, "checkout", "-q", "--detach", "FETCH_HEAD"]);
    assert.equal(readFileSync(join(clone, "answer.txt"), "utf8"), "42\n");
    assert.equal(readFileSync(join(clone, "new.txt"), "utf8"), "untracked\n");
    // nothing leaked into the repository
    assert.equal(g("stash", "list"), "");
    assert.equal(g("for-each-ref", "refs/pe-remote-docker"), "");
    assert.equal(g("diff", "--cached", "--name-only"), "");
    assert.match(g("status", "--porcelain"), /answer\.txt/);
  });
});

test("remote path expansion: {user} and ~/ resolve against the remote account; whiteale defaults are on BeeGFS", () => {
  const who = { user: "wohlgemuth", home: "/home/wohlgemuth" };
  assert.equal(expandRemotePath(whiteale.workdir, who), "/mnt/beegfs/home/wohlgemuth/pe-remote-docker/runs");
  assert.equal(
    expandRemotePath(whiteale.wpciDockerRun, who),
    "/mnt/beegfs/home/wohlgemuth/pe-remote-docker/tools/woodpecker-slurm/bin/wpci-docker-run",
  );
  assert.equal(expandRemotePath("~/x", who), "/home/wohlgemuth/x");
  assert.equal(expandRemotePath("/abs/path", who), "/abs/path");
});

test("pruneCommand (run with sh on a real tree) keeps live jobs and removes only stale directories", () => {
  const root = mkdtempSync(join(tmpdir(), "pe-rd-prune-"));
  const day = 86_400_000;
  const mk = (name: string, ageDays: number, opts: { result?: boolean; dir?: boolean } = {}) => {
    const d = join(root, name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "job.log"), "x");
    if (opts.result) writeFileSync(join(d, "result.json"), "{}");
    const t = new Date(Date.now() - ageDays * day);
    utimesSync(d, t, t);
  };
  mk("rd-fresh-done", 1, { result: true });
  mkdirSync(join(root, "rd-old-done", "nested-rd-old"), { recursive: true });
  mk("rd-old-done", 10, { result: true });
  mk("rd-live-long", 20); // 20 days old, still running: no result.json
  mk("rd-abandoned", 40); // older than the longest --time (30 d) and never finished
  mk("rd-borderline-done", 6, { result: true });
  mk("other-old", 90, { result: true }); // not an rd-* directory
  writeFileSync(join(root, "rd-file-old"), "x");
  utimesSync(join(root, "rd-file-old"), new Date(Date.now() - 90 * day), new Date(Date.now() - 90 * day));
  const r = spawnSync("sh", ["-c", pruneCommand(root)], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const left = readdirSync(root).sort();
  assert.deepEqual(left, ["other-old", "rd-borderline-done", "rd-file-old", "rd-fresh-done", "rd-live-long"]);
  assert.match(pruneCommand("/w", 3, 9), /-mtime \+9 .*-mtime \+3 /);
  assert.match(pruneCommand("/w"), /-mtime \+35 .*-mtime \+7 /);
});

test("job.sh warns instead of silently leaking a scratch dir it cannot remove", () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-rd-trap-"));
  // A directory with a non-writable subdirectory holding a file: rm -rf fails as an unprivileged user.
  const script = `set -u
SCRATCH="$(mktemp -d ${dir}/pe-rd-XXXXXX)"; mkdir "$SCRATCH/locked"; : > "$SCRATCH/locked/f"; chmod 500 "$SCRATCH/locked"
${jobScript(plan()).match(/^trap .*$/m)?.[0]}
exit 0`;
  const r = spawnSync("sh", ["-c", script], { encoding: "utf8" });
  const isRoot = process.getuid?.() === 0;
  if (!isRoot) assert.match(r.stdout, /warning: could not fully remove .*pe-rd-/);
  spawnSync("chmod", ["-R", "u+w", dir]);
});

function pollOut(opts: { sq?: string; sacct?: string; result?: boolean; log?: string }): Buffer {
  return Buffer.from(
    `SQ:${opts.sq ?? ""}\nSQN:\nSACCT:${opts.sacct ?? ""}\nRESULT:${opts.result ? "yes" : "no"}\n---LOG\n${opts.log ?? ""}`,
  );
}

const waitRec = {
  runId: "rd-20260101000000-abcd",
  cluster: "c",
  ssh: "head",
  remoteDir: "/w/rd-20260101000000-abcd",
  commit: "x",
  dirty: false,
  submittedAt: "",
  jobId: "42",
};

test("waitAndReport gives up when the job left squeue and nothing ever reports it, even if every poll succeeds", async () => {
  let polls = 0;
  const calls: string[] = [];
  const fake = async (_h: string, cmd: string) => {
    calls.push(cmd);
    if (cmd.startsWith("echo")) polls++;
    return { code: 0, stdout: pollOut({}), stderr: "" };
  };
  await assert.rejects(
    waitAndReport(waitRec, 5, false, { ssh: fake, sleep: async () => undefined }),
    /left the Slurm queue.*status rd-20260101000000-abcd/,
  );
  assert.equal(polls, 9, "the 9th consecutive missing poll fails (limit 8)");
});

test("waitAndReport: squeue showing the job resets the missing counter; failed polls do not consume it", async () => {
  const script: Array<Buffer | null> = [];
  for (let i = 0; i < 6; i++) script.push(pollOut({}));
  script.push(pollOut({ sq: "RUNNING" }));
  for (let i = 0; i < 6; i++) script.push(pollOut({}), null); // alternate gone / ssh failure
  script.push(pollOut({ result: true }));
  const polls: string[] = [];
  const fake = async (_h: string, cmd: string) => {
    if (cmd.startsWith("scancel") || cmd.startsWith("cat") || cmd.startsWith("tail"))
      return { code: 0, stdout: Buffer.from(cmd.startsWith("cat") ? '{"exitCode":0}' : ""), stderr: "" };
    polls.push(cmd);
    const next = script.shift();
    return next === undefined
      ? { code: 0, stdout: pollOut({ result: true }), stderr: "" }
      : next === null
        ? { code: 255, stdout: Buffer.alloc(0), stderr: "x" }
        : { code: 0, stdout: next, stderr: "" };
  };
  const rc = await waitAndReport(waitRec, 5, false, { ssh: fake, sleep: async () => undefined });
  assert.equal(rc, 0);
  assert.ok(polls.length >= 19);
});

test("waitAndReport gives up after too many consecutive ssh failures", async () => {
  const fake = async () => ({ code: 255, stdout: Buffer.alloc(0), stderr: "down" });
  await assert.rejects(waitAndReport(waitRec, 5, false, { ssh: fake, sleep: async () => undefined }), /lost contact/);
});
