/**
 * Configuration for `pe-remote-docker`.
 *
 * Two files, both optional:
 *
 * - the clusters file, `<pi agent dir>/remote-docker.yaml` (override the path
 *   with `PE_REMOTE_DOCKER_CONFIG`): which Slurm clusters may run Docker jobs
 *   and how to reach them. Built-in defaults describe whiteale (enabled) and
 *   futurama (disabled, under construction); the file overrides them key by key.
 * - the per-repo file, `<repo>/.pi/remote-docker.yaml`: what to build and test.
 *
 * Both are validated strictly: an unknown key or a bad value is an error that
 * names the file and the key, never a silent fallback.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { unreadableReason } from "../lifecycle/policy.ts";

export class RemoteDockerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteDockerConfigError";
  }
}

export interface Resources {
  cpus: number;
  mem: string;
  time: string;
}

export interface ClusterConfig {
  name: string;
  enabled: boolean;
  /** ssh alias of the Slurm head node. */
  ssh: string;
  partition?: string;
  reservation?: string;
  /** Used when no node carries `feature`. */
  nodelist?: string;
  /** Slurm node feature that marks Docker-capable nodes; when any node has it, `--constraint=<feature>` is used. */
  feature: string;
  /** Run directory root on the cluster; must be on a filesystem shared with the compute nodes (whiteale: BeeGFS, NOT /home). `{user}` and a leading `~/` are expanded on the cluster. */
  workdir: string;
  /** Path of `wpci-docker-run` on the cluster. `{user}` and a leading `~/` are expanded on the cluster. */
  wpciDockerRun: string;
  /** Optional `--cluster-file` passed to wpci-docker-run. */
  clusterFile?: string;
  /**
   * Hardware threads per core on the Docker nodes. Slurm with CR_CORE allocates whole cores, so a
   * request below a core gets the full core's cpuset and wpci-docker-run's containment check
   * rejects it as broader than requested. CPU requests are rounded up to a multiple of this.
   */
  threadsPerCore: number;
  defaults: Resources;
}

export interface ClustersConfig {
  defaultCluster: string;
  clusters: Record<string, ClusterConfig>;
}

export interface RepoConfig {
  dockerfile: string;
  context: string;
  test?: string;
  cpus?: number;
  mem?: string;
  time?: string;
  buildArgs: Record<string, string>;
}

export const DEFAULT_RESOURCES: Resources = { cpus: 4, mem: "8G", time: "1h" };

export function builtinClusters(): ClustersConfig {
  return {
    defaultCluster: "whiteale",
    clusters: {
      whiteale: {
        name: "whiteale",
        enabled: true,
        ssh: "woodpecker-ci",
        partition: "compute",
        reservation: "whiteale-ci-share",
        nodelist: "kvm-node-3",
        feature: "docker",
        workdir: "/mnt/beegfs/home/{user}/pe-remote-docker/runs",
        wpciDockerRun: "/mnt/beegfs/home/{user}/pe-remote-docker/tools/woodpecker-slurm/bin/wpci-docker-run",
        threadsPerCore: 2, // kvm nodes: ThreadsPerCore=2 (scontrol show node, 2026-12-09)
        defaults: { ...DEFAULT_RESOURCES },
      },
      futurama: {
        name: "futurama",
        enabled: false, // under construction
        ssh: "futurama",
        feature: "docker",
        workdir: "~/pe-remote-docker/runs",
        wpciDockerRun: "~/pe-remote-docker/tools/woodpecker-slurm/bin/wpci-docker-run",
        threadsPerCore: 1,
        defaults: { ...DEFAULT_RESOURCES },
      },
    },
  };
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function checkKeys(where: string, obj: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    throw new RemoteDockerConfigError(
      `${where}: unknown key(s) ${unknown.join(", ")} (allowed: ${allowed.join(", ")})`,
    );
  }
}

function str(where: string, key: string, v: unknown, re?: RegExp, hint?: string): string {
  if (typeof v !== "string" || v.trim() === "")
    throw new RemoteDockerConfigError(`${where}: \`${key}\` must be a non-empty string`);
  const s = v.trim();
  if (re && !re.test(s))
    throw new RemoteDockerConfigError(`${where}: \`${key}\` ${hint ?? "has an invalid value"}: ${JSON.stringify(s)}`);
  return s;
}

export const MEM_RE = /^[1-9]\d*[KMGT]?$/i;
export const TIME_RE = /^(?:[1-9]\d*[smhd]|\d+|\d+:\d{2}(?::\d{2})?|\d+-\d{1,2}(?::\d{2}){0,2})$/;

export function validateCpus(where: string, v: unknown): number {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 128) {
    throw new RemoteDockerConfigError(`${where}: \`cpus\` must be an integer from 1 to 128, got ${JSON.stringify(v)}`);
  }
  return n;
}

export function validateMem(where: string, v: unknown): string {
  return str(where, "mem", typeof v === "number" ? String(v) : v, MEM_RE, "must look like 8G, 512M or 4096");
}

export function validateTime(where: string, v: unknown): string {
  return str(
    where,
    "time",
    typeof v === "number" ? String(v) : v,
    TIME_RE,
    "must look like 1h, 90m, 45, 01:30:00 or 1-00:00:00",
  );
}

/** A repo-relative path that stays inside the repository. */
export function validateRelPath(where: string, key: string, v: unknown): string {
  const s = str(where, key, v);
  if (s.startsWith("/") || s.split("/").includes("..") || s.includes("\0")) {
    throw new RemoteDockerConfigError(
      `${where}: \`${key}\` must be a path relative to the repository root without \`..\`, got ${JSON.stringify(s)}`,
    );
  }
  return s.replace(/^\.\//, "") || ".";
}

const CLUSTER_KEYS = [
  "enabled",
  "ssh",
  "partition",
  "reservation",
  "nodelist",
  "feature",
  "workdir",
  "wpciDockerRun",
  "clusterFile",
  "threadsPerCore",
  "defaults",
] as const;

function mergeCluster(base: ClusterConfig | undefined, name: string, raw: unknown, where: string): ClusterConfig {
  if (!isPlain(raw)) throw new RemoteDockerConfigError(`${where}: cluster \`${name}\` must be a mapping`);
  checkKeys(`${where}: cluster \`${name}\``, raw, CLUSTER_KEYS);
  const w = `${where}: cluster \`${name}\``;
  const out: ClusterConfig = base
    ? { ...base, defaults: { ...base.defaults } }
    : {
        name,
        enabled: true,
        ssh: "",
        feature: "docker",
        workdir: "~/pe-remote-docker/runs",
        wpciDockerRun: "",
        threadsPerCore: 1,
        defaults: { ...DEFAULT_RESOURCES },
      };
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new RemoteDockerConfigError(`${w}: \`enabled\` must be true or false`);
    out.enabled = raw.enabled;
  }
  if (raw.ssh !== undefined) out.ssh = str(w, "ssh", raw.ssh, /^[A-Za-z0-9._@-]+$/, "must be an ssh alias or host");
  for (const key of ["partition", "reservation", "nodelist"] as const) {
    if (raw[key] !== undefined)
      out[key] =
        raw[key] === null
          ? undefined
          : str(w, key, raw[key], /^[A-Za-z0-9._,\[\]-]+$/, "has characters Slurm does not accept");
  }
  if (raw.feature !== undefined) out.feature = str(w, "feature", raw.feature, /^[A-Za-z0-9._-]+$/);
  if (raw.workdir !== undefined)
    out.workdir = str(w, "workdir", raw.workdir, /^(~\/|\/)[^\0'"\n]*$/, "must be absolute or start with ~/");
  if (raw.wpciDockerRun !== undefined)
    out.wpciDockerRun = str(
      w,
      "wpciDockerRun",
      raw.wpciDockerRun,
      /^(~\/|\/)[^\0'"\n]*$/,
      "must be absolute or start with ~/",
    );
  if (raw.clusterFile !== undefined) {
    out.clusterFile =
      raw.clusterFile === null
        ? undefined
        : str(w, "clusterFile", raw.clusterFile, /^(~\/|\/)[^\0'"\n]*$/, "must be absolute or start with ~/");
  }
  if (raw.threadsPerCore !== undefined) {
    const t = raw.threadsPerCore;
    if (typeof t !== "number" || !Number.isInteger(t) || t < 1 || t > 8)
      throw new RemoteDockerConfigError(
        `${w}: \`threadsPerCore\` must be an integer from 1 to 8, got ${JSON.stringify(t)}`,
      );
    out.threadsPerCore = t;
  }
  if (raw.defaults !== undefined) {
    if (!isPlain(raw.defaults)) throw new RemoteDockerConfigError(`${w}: \`defaults\` must be a mapping`);
    checkKeys(`${w}: defaults`, raw.defaults, ["cpus", "mem", "time"]);
    if (raw.defaults.cpus !== undefined) out.defaults.cpus = validateCpus(`${w}: defaults`, raw.defaults.cpus);
    if (raw.defaults.mem !== undefined) out.defaults.mem = validateMem(`${w}: defaults`, raw.defaults.mem);
    if (raw.defaults.time !== undefined) out.defaults.time = validateTime(`${w}: defaults`, raw.defaults.time);
  }
  if (out.enabled && !out.ssh) throw new RemoteDockerConfigError(`${w}: enabled cluster needs \`ssh\``);
  if (out.enabled && !out.wpciDockerRun)
    throw new RemoteDockerConfigError(`${w}: enabled cluster needs \`wpciDockerRun\``);
  return out;
}

/** Merge a parsed clusters file over the built-in defaults. `raw` undefined means "no file". */
export function parseClustersConfig(raw: unknown, where = "remote-docker.yaml"): ClustersConfig {
  const cfg = builtinClusters();
  if (raw === undefined || raw === null) return cfg;
  if (!isPlain(raw)) throw new RemoteDockerConfigError(`${where}: top level must be a mapping`);
  checkKeys(where, raw, ["defaultCluster", "clusters"]);
  if (raw.clusters !== undefined) {
    if (!isPlain(raw.clusters))
      throw new RemoteDockerConfigError(`${where}: \`clusters\` must be a mapping of name to cluster`);
    for (const [name, c] of Object.entries(raw.clusters)) {
      if (!/^[A-Za-z0-9._-]+$/.test(name))
        throw new RemoteDockerConfigError(`${where}: invalid cluster name ${JSON.stringify(name)}`);
      cfg.clusters[name] = mergeCluster(cfg.clusters[name], name, c, where);
    }
  }
  if (raw.defaultCluster !== undefined) cfg.defaultCluster = str(where, "defaultCluster", raw.defaultCluster);
  if (!cfg.clusters[cfg.defaultCluster]) {
    throw new RemoteDockerConfigError(
      `${where}: defaultCluster \`${cfg.defaultCluster}\` is not defined under clusters`,
    );
  }
  return cfg;
}

export function clustersConfigPath(agentDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PE_REMOTE_DOCKER_CONFIG?.trim();
  return explicit || join(agentDir, "remote-docker.yaml");
}

async function readYamlFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return parseYaml(text);
  } catch (err) {
    throw new RemoteDockerConfigError(`${path}: unreadable: ${unreadableReason(err)}`);
  }
}

export async function loadClustersConfig(
  agentDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ClustersConfig> {
  const path = clustersConfigPath(agentDir, env);
  return parseClustersConfig(await readYamlFile(path), path);
}

/** Pick the cluster to run on. A disabled cluster is an error when named, and never the implicit choice. */
export function resolveCluster(cfg: ClustersConfig, requested?: string): ClusterConfig {
  const name = requested ?? cfg.defaultCluster;
  const cluster = cfg.clusters[name];
  if (!cluster) {
    throw new RemoteDockerConfigError(`unknown cluster \`${name}\` (known: ${Object.keys(cfg.clusters).join(", ")})`);
  }
  if (!cluster.enabled) {
    const enabled = Object.values(cfg.clusters)
      .filter((c) => c.enabled)
      .map((c) => c.name);
    throw new RemoteDockerConfigError(
      `cluster \`${name}\` is disabled (set \`enabled: true\` in the clusters file once it is ready); enabled clusters: ${enabled.join(", ") || "none"}`,
    );
  }
  return cluster;
}

const REPO_KEYS = ["dockerfile", "context", "test", "cpus", "mem", "time", "buildArgs"] as const;

export function defaultRepoConfig(): RepoConfig {
  return { dockerfile: "Dockerfile", context: ".", buildArgs: {} };
}

export function parseRepoConfig(raw: unknown, where = ".pi/remote-docker.yaml"): RepoConfig {
  const cfg = defaultRepoConfig();
  if (raw === undefined || raw === null) return cfg;
  if (!isPlain(raw)) throw new RemoteDockerConfigError(`${where}: top level must be a mapping`);
  checkKeys(where, raw, REPO_KEYS);
  if (raw.dockerfile !== undefined) cfg.dockerfile = validateRelPath(where, "dockerfile", raw.dockerfile);
  if (raw.context !== undefined) cfg.context = validateRelPath(where, "context", raw.context);
  if (raw.test !== undefined && raw.test !== null) cfg.test = str(where, "test", raw.test);
  if (raw.cpus !== undefined) cfg.cpus = validateCpus(where, raw.cpus);
  if (raw.mem !== undefined) cfg.mem = validateMem(where, raw.mem);
  if (raw.time !== undefined) cfg.time = validateTime(where, raw.time);
  if (raw.buildArgs !== undefined && raw.buildArgs !== null) {
    if (!isPlain(raw.buildArgs))
      throw new RemoteDockerConfigError(`${where}: \`buildArgs\` must be a mapping of NAME to value`);
    for (const [k, v] of Object.entries(raw.buildArgs)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
        throw new RemoteDockerConfigError(`${where}: invalid build arg name ${JSON.stringify(k)}`);
      if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
        throw new RemoteDockerConfigError(`${where}: build arg \`${k}\` must be a string, number or boolean`);
      }
      cfg.buildArgs[k] = String(v);
    }
  }
  return cfg;
}

export async function loadRepoConfig(repoRoot: string): Promise<RepoConfig> {
  const path = join(repoRoot, ".pi", "remote-docker.yaml");
  return parseRepoConfig(await readYamlFile(path), path);
}
