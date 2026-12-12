/** Orchestration of `pe-remote-docker run|status|logs|cancel` against a real Slurm cluster over ssh. */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createBundle, headCommit, repoRootOf } from "./bundle.ts";
import {
  type ClusterConfig,
  RemoteDockerConfigError,
  type RepoConfig,
  type Resources,
  loadClustersConfig,
  loadRepoConfig,
  resolveCluster,
  validateCpus,
  validateMem,
  validateRelPath,
  validateTime,
} from "./config.ts";
import { type RunPlan, innerScript, jobScript, pruneCommand, sbatchCommand, selectNodes, shq } from "./plan.ts";
import { type RemoteIdentity, expandRemotePath, scpTo, ssh, sshOk } from "./remote.ts";
import { type RunRecord, loadRun, newRunId, runDir, saveRun } from "./state.ts";

export interface RunOptions {
  cwd: string;
  agentDir: string;
  test?: string;
  dockerfile?: string;
  context?: string;
  cpus?: string;
  mem?: string;
  time?: string;
  cluster?: string;
  dryRun?: boolean;
  detach?: boolean;
  tail?: number;
}

export interface RunSummary {
  runId: string;
  jobId: string | null;
  cluster: string;
  node: string | null;
  state: string;
  exitCode: number | null;
  imageId: string | null;
  buildSeconds: number | null;
  testSeconds: number | null;
  logPath: string;
  outcome?: string;
}

const TERMINAL = /^(COMPLETED|FAILED|CANCELLED|TIMEOUT|OUT_OF_MEMORY|NODE_FAIL|BOOT_FAIL|DEADLINE|PREEMPTED)/;

/** Merge flags over repo config over cluster defaults. */
export function effectiveResources(
  cluster: ClusterConfig,
  repo: RepoConfig,
  opts: Pick<RunOptions, "cpus" | "mem" | "time">,
): Resources {
  const requested = opts.cpus !== undefined ? validateCpus("--cpus", opts.cpus) : (repo.cpus ?? cluster.defaults.cpus);
  const perCore = cluster.threadsPerCore;
  return {
    // Whole cores: see ClusterConfig.threadsPerCore.
    cpus: Math.ceil(requested / perCore) * perCore,
    mem: opts.mem !== undefined ? validateMem("--mem", opts.mem) : (repo.mem ?? cluster.defaults.mem),
    time: opts.time !== undefined ? validateTime("--time", opts.time) : (repo.time ?? cluster.defaults.time),
  };
}

export interface PollState {
  squeueState: string;
  squeueNode: string;
  sacct: string;
  hasResult: boolean;
  log: Buffer;
}

const LOG_MARK = Buffer.from("---LOG\n");

/** Parse the output of the remote poll command (see pollCommand). */
export function parsePoll(stdout: Buffer): PollState {
  const at = stdout.indexOf(LOG_MARK);
  const head = (at < 0 ? stdout : stdout.subarray(0, at)).toString();
  const log = at < 0 ? Buffer.alloc(0) : stdout.subarray(at + LOG_MARK.length);
  const get = (k: string) => new RegExp(`^${k}:(.*)$`, "m").exec(head)?.[1]?.trim() ?? "";
  return {
    squeueState: get("SQ"),
    squeueNode: get("SQN"),
    sacct: get("SACCT"),
    hasResult: get("RESULT") === "yes",
    log,
  };
}

export function pollCommand(jobId: string, remoteDir: string, offset: number): string {
  const j = shq(jobId);
  const d = shq(remoteDir);
  return [
    `echo "SQ:$(squeue -h -j ${j} -o %T 2>/dev/null | head -n 1)"`,
    `echo "SQN:$(squeue -h -j ${j} -o %N 2>/dev/null | head -n 1)"`,
    `echo "SACCT:$(sacct -n -P -X -j ${j} -o State,ExitCode,NodeList 2>/dev/null | head -n 1)"`,
    `if [ -f ${d}/result.json ]; then echo RESULT:yes; else echo RESULT:no; fi`,
    "echo ---LOG",
    `tail -c +${offset + 1} ${d}/job.log 2>/dev/null; true`,
  ].join("; ");
}

async function whoAmI(host: string): Promise<RemoteIdentity> {
  const [user = "", home = ""] = (await sshOk(host, "id -un; cd ~ && pwd -P")).trim().split("\n");
  if (!user || !home) throw new Error(`could not determine the remote account on ${host}`);
  return { user, home };
}

export async function buildPlan(
  opts: RunOptions,
  repoRoot: string,
  runId: string,
  commit: string,
  bundleRef: string,
): Promise<{ plan: RunPlan; cluster: ClusterConfig }> {
  const clusters = await loadClustersConfig(opts.agentDir);
  const cluster = resolveCluster(clusters, opts.cluster);
  const repo = await loadRepoConfig(repoRoot);
  if (opts.dockerfile) repo.dockerfile = validateRelPath("--dockerfile", "dockerfile", opts.dockerfile);
  if (opts.context) repo.context = validateRelPath("--context", "context", opts.context);
  if (opts.test) repo.test = opts.test;
  const resources = effectiveResources(cluster, repo, opts);
  const who = await whoAmI(cluster.ssh);
  const sinfo = await sshOk(
    cluster.ssh,
    `sinfo -h -N ${cluster.partition ? `-p ${shq(cluster.partition)} ` : ""}-o '%N|%f'`,
  );
  const selection = selectNodes(cluster, sinfo);
  const plan: RunPlan = {
    runId,
    cluster,
    selection,
    resources,
    remoteDir: `${expandRemotePath(cluster.workdir, who)}/${runId}`,
    bundleRef,
    commit,
    repo,
    wpciDockerRun: expandRemotePath(cluster.wpciDockerRun, who),
    clusterFile: cluster.clusterFile ? expandRemotePath(cluster.clusterFile, who) : undefined,
  };
  return { plan, cluster };
}

function note(msg: string): void {
  process.stderr.write(`[pe-remote-docker] ${msg}\n`);
}

export async function runCommand(opts: RunOptions): Promise<number> {
  const repoRoot = await repoRootOf(opts.cwd);
  const runId = newRunId();
  const stateDir = runDir(runId);
  await mkdir(stateDir, { recursive: true });

  if (opts.dryRun) {
    const head = await headCommit(repoRoot);
    const { plan } = await buildPlan(opts, repoRoot, runId, head, `refs/pe-remote-docker/${runId}`);
    process.stdout.write(
      `${JSON.stringify({ dryRun: true, runId, cluster: plan.cluster.name, selection: plan.selection, resources: plan.resources, remoteDir: plan.remoteDir, sbatch: sbatchCommand(plan), jobScript: jobScript(plan), innerScript: innerScript(plan) }, null, 2)}\n`,
    );
    await rm(stateDir, { recursive: true, force: true });
    return 0;
  }

  // Ctrl-C / SIGTERM at any point from here on: if a job id exists, cancel exactly that job.
  let submitted: { ssh: string; jobId: string } | undefined;
  const disarm = armCancelOnSignal(() => submitted);
  try {
    const bundle = await createBundle(repoRoot, runId, join(stateDir, "repo.bundle"));
    note(`${runId}: bundled ${bundle.dirty ? "HEAD + uncommitted changes" : "HEAD"} (${bundle.commit.slice(0, 12)})`);
    const { plan, cluster } = await buildPlan(opts, repoRoot, runId, bundle.commit, bundle.ref);
    const jobPath = join(stateDir, "job.sh");
    const innerPath = join(stateDir, "inner.sh");
    await writeFile(jobPath, jobScript(plan), { mode: 0o755 });
    await writeFile(innerPath, innerScript(plan), { mode: 0o755 });
    // Old run directories (bundle, job log, result.json) would otherwise pile up on BeeGFS.
    await sshOk(cluster.ssh, `${pruneCommand(dirname(plan.remoteDir))}; mkdir -p ${shq(plan.remoteDir)}`);
    await scpTo(cluster.ssh, [bundle.bundlePath, jobPath, innerPath], plan.remoteDir);
    await rm(bundle.bundlePath, { force: true });
    const sbatch = sbatchCommand(plan);
    const out = (await sshOk(cluster.ssh, `cd ${shq(plan.remoteDir)} && ${sbatch}`)).trim();
    const jobId = out.split(";")[0] ?? "";
    if (!/^\d+$/.test(jobId)) throw new Error(`sbatch did not return a job id: ${JSON.stringify(out)}`);
    submitted = { ssh: cluster.ssh, jobId };
    try {
      const rec: RunRecord = {
        runId,
        cluster: cluster.name,
        ssh: cluster.ssh,
        remoteDir: plan.remoteDir,
        commit: bundle.commit,
        dirty: bundle.dirty,
        submittedAt: new Date().toISOString(),
        jobId,
        sbatch,
      };
      await saveRun(rec);
      note(`${runId}: submitted job ${jobId} on ${cluster.name} (${sbatch})`);
      if (opts.detach) {
        process.stdout.write(
          `${JSON.stringify({ runId, jobId, cluster: cluster.name, state: "SUBMITTED", logPath: `${cluster.ssh}:${plan.remoteDir}/job.log` })}\n`,
        );
        return 0;
      }
      return await waitAndReport(rec, opts.tail ?? 40, true);
    } catch (err) {
      // The job exists but this client failed: do not leave it running unattended. Only our own job id.
      note(`${runId}: ${(err as Error).message}; cancelling job ${jobId}`);
      await scancelOwn(submitted);
      throw err;
    }
  } finally {
    disarm();
  }
}

/** Best-effort `scancel` of the one job this run submitted; never throws. */
async function scancelOwn(job: { ssh: string; jobId: string }, sshFn: typeof ssh = ssh): Promise<void> {
  await sshFn(job.ssh, `scancel ${shq(job.jobId)}`, 20_000).catch(() => undefined);
}

/** On SIGINT/SIGTERM cancel the submitted job (if any) and exit. Returns the disposer. */
function armCancelOnSignal(current: () => { ssh: string; jobId: string } | undefined): () => void {
  let fired = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (fired) return;
    fired = true;
    const job = current();
    if (job) note(`${sig}: cancelling job ${job.jobId} (only this run's job)`);
    void (job ? scancelOwn(job) : Promise.resolve()).finally(() => process.exit(sig === "SIGINT" ? 130 : 143));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

export interface WaitDeps {
  ssh?: typeof ssh;
  sleep?: (ms: number) => Promise<void>;
}

/** Consecutive failed polls tolerated, and polls with the job in neither squeue nor accounting nor result.json. */
const MAX_LOST_POLLS = 20;
const MAX_MISSING_POLLS = 8;

/** Poll until the job ends, streaming new log lines to stderr; Ctrl-C / SIGTERM scancels only this job. */
export async function waitAndReport(
  rec: RunRecord,
  tailLines: number,
  stream: boolean,
  deps: WaitDeps = {},
): Promise<number> {
  const jobId = rec.jobId as string;
  const run = deps.ssh ?? ssh;
  const nap = deps.sleep ?? sleep;
  const disarm = armCancelOnSignal(() => ({ ssh: rec.ssh, jobId }));
  let offset = 0;
  let delay = 2000;
  let lostPolls = 0; // consecutive ssh/poll failures
  let missingPolls = 0; // polls since squeue last showed the job, with no sacct/result evidence
  let last: PollState | undefined;
  try {
    for (;;) {
      const r = await run(rec.ssh, pollCommand(jobId, rec.remoteDir, offset), 45_000).catch(() => undefined);
      if (!r || r.code !== 0) {
        if (++lostPolls > MAX_LOST_POLLS)
          throw new Error(`lost contact with ${rec.ssh} while waiting for job ${jobId}`);
        await nap(delay);
        continue;
      }
      lostPolls = 0;
      const p = parsePoll(r.stdout);
      last = p;
      if (p.log.length > 0) {
        offset += p.log.length;
        if (stream) process.stderr.write(p.log);
        delay = 2000;
      } else delay = Math.min(delay * 1.5, 15_000);
      const sacctState = p.sacct.split("|")[0] ?? "";
      if (p.squeueState === "") {
        if (p.hasResult || TERMINAL.test(sacctState)) break;
        if (++missingPolls > MAX_MISSING_POLLS) {
          throw new Error(
            `job ${jobId} left the Slurm queue but neither accounting nor result.json reported an outcome (${rec.ssh}:${rec.remoteDir}); check with: pe-remote-docker status ${rec.runId}`,
          );
        }
      } else missingPolls = 0;
      await nap(delay);
    }
  } finally {
    disarm();
  }
  return report(rec, last, tailLines, run);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchResult(rec: RunRecord, run: typeof ssh): Promise<Record<string, unknown> | undefined> {
  const r = await run(rec.ssh, `cat ${shq(`${rec.remoteDir}/result.json`)} 2>/dev/null`);
  if (r.code !== 0 || r.stdout.length === 0) return undefined;
  try {
    return JSON.parse(r.stdout.toString()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const realNode = (n?: string) => (n && !/^(None assigned|\(null\)|None)$/i.test(n) ? n : null);

export async function summarize(rec: RunRecord, p?: PollState, run: typeof ssh = ssh): Promise<RunSummary> {
  const result = await fetchResult(rec, run);
  const [sacctState, sacctExit, sacctNode] = (p?.sacct ?? "").split("|");
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  const sacctRc = sacctExit ? Number(sacctExit.split(":")[0]) : Number.NaN;
  return {
    runId: rec.runId,
    jobId: rec.jobId ?? null,
    cluster: rec.cluster,
    node: str(result?.node) ?? realNode(sacctNode) ?? realNode(p?.squeueNode),
    state: sacctState || p?.squeueState || (result ? "COMPLETED" : "UNKNOWN"),
    exitCode:
      num(result?.exitCode) ??
      (Number.isNaN(sacctRc) || !/^(COMPLETED|FAILED)/.test(sacctState ?? "") ? null : sacctRc),
    imageId: str(result?.imageId),
    buildSeconds: num(result?.buildSeconds),
    testSeconds: num(result?.testSeconds),
    logPath: `${rec.ssh}:${rec.remoteDir}/job.log`,
    outcome: str(result?.outcome) ?? undefined,
  };
}

async function report(rec: RunRecord, p: PollState | undefined, tailLines: number, run: typeof ssh): Promise<number> {
  const summary = await summarize(rec, p, run);
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  const tail = await run(rec.ssh, `tail -n ${tailLines} ${shq(`${rec.remoteDir}/job.log`)} 2>/dev/null`);
  process.stdout.write(
    `--- last ${tailLines} log lines (full log: pe-remote-docker logs ${rec.runId}) ---\n${tail.stdout.toString()}`,
  );
  if (summary.exitCode === 0) return 0;
  return summary.exitCode && summary.exitCode > 0 && summary.exitCode < 256 ? summary.exitCode : 1;
}

export async function statusCommand(runId: string): Promise<number> {
  const rec = await loadRun(runId);
  if (!rec.jobId) throw new Error(`run ${runId} has no job id (it never reached sbatch)`);
  const r = await ssh(rec.ssh, pollCommand(rec.jobId, rec.remoteDir, Number.MAX_SAFE_INTEGER - 1));
  if (r.code !== 0) throw new Error(`ssh ${rec.ssh} failed: ${r.stderr.trim()}`);
  const summary = await summarize(rec, parsePoll(r.stdout));
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  return 0;
}

export async function logsCommand(runId: string, tail?: number): Promise<number> {
  const rec = await loadRun(runId);
  const log = shq(`${rec.remoteDir}/job.log`);
  const r = await ssh(rec.ssh, tail ? `tail -n ${tail} ${log}` : `cat ${log}`, 120_000);
  if (r.code !== 0) throw new Error(`could not read ${rec.ssh}:${rec.remoteDir}/job.log: ${r.stderr.trim()}`);
  process.stdout.write(r.stdout);
  return 0;
}

export async function cancelCommand(runId: string): Promise<number> {
  const rec = await loadRun(runId);
  if (!rec.jobId || !/^\d+$/.test(rec.jobId)) throw new Error(`run ${runId} has no job id`);
  // Only the job id recorded for THIS run is cancelled.
  const r = await ssh(
    rec.ssh,
    `scancel ${shq(rec.jobId)}; sleep 2; echo "SQ:$(squeue -h -j ${shq(rec.jobId)} -o %T 2>/dev/null)"; sacct -n -P -X -j ${shq(rec.jobId)} -o State,ExitCode | head -n 1`,
  );
  if (r.code !== 0) throw new Error(`scancel failed: ${r.stderr.trim()}`);
  process.stdout.write(
    `${JSON.stringify({ runId, jobId: rec.jobId, cancelRequested: true, after: r.stdout.toString().trim().split("\n") })}\n`,
  );
  return 0;
}

export { RemoteDockerConfigError };
