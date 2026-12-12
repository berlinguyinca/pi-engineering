/**
 * Pure builders for a remote Docker run: node selection, the sbatch command
 * line, and the two generated scripts (job.sh runs under Slurm, inner.sh runs
 * inside the per-job rootless Docker environment that `wpci-docker-run` sets up).
 */
import { type ClusterConfig, RemoteDockerConfigError, type RepoConfig, type Resources } from "./config.ts";

/** POSIX single-quote a value for a shell command line. */
export function shq(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export type NodeSelection = { kind: "constraint"; feature: string } | { kind: "nodelist"; nodelist: string };

/**
 * Choose how to pin the job. `sinfoOutput` is `sinfo -h -N -o '%N|%f'` for the cluster's partition.
 * When any node reports the cluster's Docker feature the job uses `--constraint=<feature>` (so
 * nodes the owner converts later are picked up with no config change); otherwise the configured
 * nodelist is used.
 */
export function selectNodes(cluster: ClusterConfig, sinfoOutput: string): NodeSelection {
  for (const line of sinfoOutput.split("\n")) {
    const features = (line.split("|")[1] ?? "").split(",").map((f) => f.trim().replace(/\*$/, ""));
    if (features.includes(cluster.feature)) return { kind: "constraint", feature: cluster.feature };
  }
  if (cluster.nodelist) return { kind: "nodelist", nodelist: cluster.nodelist };
  throw new RemoteDockerConfigError(
    `cluster \`${cluster.name}\`: no node reports Slurm feature \`${cluster.feature}\` and no \`nodelist\` is configured`,
  );
}

/** Normalize a human time (1h, 90m, 45, 2d, HH:MM:SS) into a Slurm `--time` value. */
export function slurmTime(time: string): string {
  const m = /^(\d+)([smhd])$/.exec(time);
  if (!m) return time;
  const n = Number(m[1]);
  const pad = (x: number) => String(x).padStart(2, "0");
  if (m[2] === "d") return `${n}-00:00:00`;
  const minutes = m[2] === "h" ? n * 60 : m[2] === "m" ? n : Math.ceil(n / 60);
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}:00`;
}

export interface RunPlan {
  runId: string;
  cluster: ClusterConfig;
  selection: NodeSelection;
  resources: Resources;
  /** Absolute run directory on the cluster. */
  remoteDir: string;
  /** Ref name inside the bundle and the commit it names. */
  bundleRef: string;
  commit: string;
  repo: RepoConfig;
  /** Absolute wpci-docker-run path and optional absolute cluster file on the cluster. */
  wpciDockerRun: string;
  clusterFile?: string;
}

export function sbatchArgs(plan: RunPlan): string[] {
  const c = plan.cluster;
  const args = ["--parsable", `--job-name=${plan.runId}`];
  if (c.partition) args.push(`--partition=${c.partition}`);
  if (plan.selection.kind === "constraint") {
    // Nodes carrying the docker feature are general compute nodes; pinning the
    // job to the CI reservation would hide every docker node outside it.
    args.push(`--constraint=${plan.selection.feature}`);
  } else {
    if (c.reservation) args.push(`--reservation=${c.reservation}`);
    args.push(`--nodelist=${plan.selection.nodelist}`);
  }
  args.push(
    "--nodes=1",
    "--ntasks=1",
    `--cpus-per-task=${plan.resources.cpus}`,
    // Whiteale has DefMemPerNode=UNLIMITED: a job without --mem pends forever.
    `--mem=${plan.resources.mem}`,
    `--time=${slurmTime(plan.resources.time)}`,
    `--chdir=${plan.remoteDir}`,
    `--output=${plan.remoteDir}/job.log`,
  );
  return args;
}

/** Days a finished run (one with result.json) is kept on the cluster before a later run removes it. */
export const RUN_RETENTION_DAYS = 7;
/** Days after which any run directory goes, finished or not; longer than the longest allowed `--time` (30 days). */
export const RUN_MAX_AGE_DAYS = 35;

/**
 * Best-effort removal of stale run directories directly under the cluster workdir: a run directory that holds
 * result.json and is older than `days`, or any `rd-*` directory older than `maxDays`. A live long job's directory
 * (no result.json yet) is never removed before `maxDays`.
 */
export function pruneCommand(workdir: string, days = RUN_RETENTION_DAYS, maxDays = RUN_MAX_AGE_DAYS): string {
  return `find ${shq(workdir)} -mindepth 1 -maxdepth 1 -type d -name 'rd-*' \\( -mtime +${maxDays} -o \\( -mtime +${days} -exec test -f '{}/result.json' \\; \\) \\) -exec rm -rf -- {} + 2>/dev/null || true`;
}

export function sbatchCommand(plan: RunPlan): string {
  return ["sbatch", ...sbatchArgs(plan), `${plan.remoteDir}/job.sh`]
    .map((a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : shq(a)))
    .join(" ");
}

/** The image tag used inside the per-job daemon (discarded with it). */
export function imageTag(runId: string): string {
  return `pe-rd-${runId.toLowerCase().replace(/[^a-z0-9_.-]/g, "-")}:latest`;
}

export function innerScript(plan: RunPlan): string {
  const buildArgs = Object.entries(plan.repo.buildArgs)
    .map(([k, v]) => ` --build-arg ${shq(`${k}=${v}`)}`)
    .join("");
  const tag = imageTag(plan.runId);
  const lines = [
    "#!/bin/bash",
    `# generated by pe-remote-docker, run ${plan.runId}; runs inside wpci-docker-run (DOCKER_HOST is set)`,
    "set -u",
    // wpci-docker-run does not forward our environment, so the paths arrive as arguments.
    'PE_SRC="$1"; PE_RUN_DIR="$2"',
    'cd "$PE_SRC" || exit 70',
    `kv() { printf '%s=%s\\n' "$1" "$2" >> "$PE_RUN_DIR/inner.kv"; }`,
    `IMG=${shq(tag)}`,
    "B0=$(date +%s)",
    `docker build -t "$IMG" -f ${shq(plan.repo.dockerfile)}${buildArgs} ${shq(plan.repo.context)}`,
    "BRC=$?",
    'kv buildSeconds "$(( $(date +%s) - B0 ))"',
    'if [ "$BRC" -ne 0 ]; then kv phase build; exit "$BRC"; fi',
    `kv imageId "$(docker image inspect -f '{{.Id}}' "$IMG")"`,
  ];
  if (plan.repo.test) {
    lines.push(
      "T0=$(date +%s)",
      // The test string is a shell command; clear any ENTRYPOINT so it runs as written.
      `docker run --rm --entrypoint '' "$IMG" sh -c ${shq(plan.repo.test)}`,
      "TRC=$?",
      'kv testSeconds "$(( $(date +%s) - T0 ))"',
      "kv phase test",
      'exit "$TRC"',
    );
  } else {
    lines.push("kv phase build", "exit 0");
  }
  return `${lines.join("\n")}\n`;
}

export function jobScript(plan: RunPlan): string {
  const wpci = [
    shq(plan.wpciDockerRun),
    ...(plan.clusterFile ? ["--cluster-file", shq(plan.clusterFile)] : []),
    "--",
    "bash",
    '"$RUN_DIR/inner.sh"',
    '"$SCRATCH/src"',
    '"$RUN_DIR"',
  ].join(" ");
  return `#!/bin/bash
# generated by pe-remote-docker, run ${plan.runId}
set -u
RUN_DIR=${shq(plan.remoteDir)}
RUN_ID=${shq(plan.runId)}
SCRATCH="$(mktemp -d "\${SLURM_TMPDIR:-/tmp}/pe-rd-XXXXXX")"
# Rootless Docker can leave subuid-owned files that rm cannot remove: say so instead of leaking silently.
trap 'rm -rf "$SCRATCH" 2>/dev/null; [ -e "$SCRATCH" ] && echo "[pe-remote-docker] warning: could not fully remove $SCRATCH on $(hostname) (subuid-owned files?); remove it there"' EXIT
: > "$RUN_DIR/inner.kv"
echo "[pe-remote-docker] run=$RUN_ID job=\${SLURM_JOB_ID:-?} node=$(hostname) scratch=$SCRATCH commit=${plan.commit}"
J0=$(date +%s)
PHASE=clone
git init -q "$SCRATCH/src" && git -C "$SCRATCH/src" fetch -q "$RUN_DIR/repo.bundle" ${shq(plan.bundleRef)} && git -C "$SCRATCH/src" checkout -q --detach FETCH_HEAD
RC=$?
if [ "$RC" -eq 0 ]; then
  PHASE=daemon
  ${wpci}
  RC=$?
else
  echo "[pe-remote-docker] cloning the bundle failed (rc=$RC)"
fi
kvget() { grep "^$1=" "$RUN_DIR/inner.kv" 2>/dev/null | tail -n 1 | cut -d= -f2-; }
jstr() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')"; }
jnum() { case "$1" in ''|*[!0-9]*) printf 'null';; *) printf '%s' "$1";; esac; }
INNER_PHASE="$(kvget phase)"
[ -n "$INNER_PHASE" ] && PHASE="$INNER_PHASE"
if [ "$RC" -eq 0 ]; then OUTCOME=passed; else OUTCOME="failed_$PHASE"; fi
printf '{"runId":%s,"jobId":%s,"node":%s,"outcome":%s,"phase":%s,"exitCode":%s,"imageId":%s,"buildSeconds":%s,"testSeconds":%s,"totalSeconds":%s,"finishedAt":%s}\\n' \\
  "$(jstr "$RUN_ID")" "$(jstr "\${SLURM_JOB_ID:-}")" "$(jstr "$(hostname)")" "$(jstr "$OUTCOME")" "$(jstr "$PHASE")" "$RC" \\
  "$(jstr "$(kvget imageId)")" "$(jnum "$(kvget buildSeconds)")" "$(jnum "$(kvget testSeconds)")" "$(( $(date +%s) - J0 ))" "$(jstr "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" > "$RUN_DIR/result.json.tmp"
mv "$RUN_DIR/result.json.tmp" "$RUN_DIR/result.json"
exit "$RC"
`;
}
