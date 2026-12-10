import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import { effectiveResources, parsePoll, pollCommand } from "../../src/remoteDocker/run.ts";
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

test("node selection: --constraint=docker as soon as any node carries the feature", () => {
  assert.deepEqual(selectNodes(whiteale, "kvm-node-3|g7,docker\nkvm-node-4|g7\n"), {
    kind: "constraint",
    feature: "docker",
  });
  assert.deepEqual(selectNodes(whiteale, "kvm-node-4|docker*\n"), { kind: "constraint", feature: "docker" });
  // a different feature that merely contains the word does not count
  assert.deepEqual(selectNodes(whiteale, "kvm-node-4|dockerless\n"), { kind: "nodelist", nodelist: "kvm-node-3" });
});

test("node selection: error when neither feature nor nodelist exists (futurama defaults)", () => {
  const futurama = parseClustersConfig(undefined).clusters.futurama!;
  assert.throws(() => selectNodes(futurama, "n1|x\n"), /no node reports Slurm feature `docker` and no `nodelist`/);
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
  assert.match(job, /trap 'rm -rf "\$SCRATCH"' EXIT/);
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

test("pruneCommand removes only old rd-* run directories directly under the workdir", () => {
  const cmd = pruneCommand("/mnt/beegfs/home/wohlgemuth/pe-remote-docker/runs");
  assert.equal(
    cmd,
    "find '/mnt/beegfs/home/wohlgemuth/pe-remote-docker/runs' -mindepth 1 -maxdepth 1 -type d -name 'rd-*' -mtime +7 -exec rm -rf -- {} + 2>/dev/null || true",
  );
  assert.match(pruneCommand("/w", 3), /-mtime \+3 /);
});
