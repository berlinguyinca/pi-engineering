/**
 * Runtime housekeeping: reclaim what autonomous runs leave behind.
 *
 * Binds the worktree janitor (src/git/worktreeJanitor.ts) to the mission store
 * so live missions keep their worktrees, and runs the shared Rust cache sweep
 * (src/git/rustBuildCache.ts). Invoked at session start, on a timer while a
 * session stays open, and on demand through `/gc`.
 */

import { dirname, join } from "node:path";
import { GitRepo } from "../git/GitRepo.ts";
import {
  type RustCacheSweepReport,
  hasRootMarker,
  rustCacheEnabled,
  rustCacheMaxAgeMs,
  rustCacheRoot,
  rustTargetDir,
  sweepRustCache,
} from "../git/rustBuildCache.ts";
import {
  DEFAULT_PURGE_OLDER_THAN_DAYS,
  MIN_PURGE_OLDER_THAN_DAYS,
  type TrashPurgeReport,
  defaultTrashRoot,
  listOrphanTrash,
  purgeTrash,
  shellQuote,
  symlinkedRootProblem,
  trashRootInsideProblem,
} from "../git/trashStore.ts";
import {
  type JanitorReport,
  type OwnerLiveness,
  type UnmarkedWorktreeRow,
  type WorktreeOwner,
  describeJanitorReport,
  previewUnmarkedWorktrees,
  sweepWorktrees,
} from "../git/worktreeJanitor.ts";
import type { MissionStatus } from "../missions/types.ts";
import { discoverMissionHandover } from "./host/missionHandover.ts";

/**
 * Mission statuses after which a mission never touches its worktrees again.
 * FAILED is deliberately absent: a failed mission can be reopened and resumed
 * in the same worktree, so its checkout is never reclaimed.
 */
const TERMINAL_MISSION_STATUSES: ReadonlySet<MissionStatus> = new Set<MissionStatus>(["COMPLETE", "CANCELED"]);

/** The slice of the old missions' history the janitor needs; keeps the binding testable. */
export interface MissionLookup {
  getMission(
    missionId: string,
  ): { status: MissionStatus; completed_at?: string | null; updated_at?: string } | undefined;
  getTask(taskId: string): { mission_id: string } | undefined;
}

/**
 * Liveness of a worktree's owning mission. `terminal` only when a source
 * proves it (this process's store, or the durable event log which also holds
 * missions run by OTHER pi processes); a mission nobody here knows is
 * `unknown`, which the janitor treats as keep.
 */
export function missionOwnerLiveness(
  store: MissionLookup | null | undefined,
  durableStatuses: Readonly<Record<string, string>> = {},
): (owner: WorktreeOwner) => OwnerLiveness {
  return (owner) => {
    const missionId = owner.missionId ?? (owner.taskId ? store?.getTask(owner.taskId)?.mission_id : undefined);
    if (!missionId) return "unknown";
    const statuses = [store?.getMission(missionId)?.status, durableStatuses[missionId]].filter(
      (s): s is string => typeof s === "string",
    );
    if (statuses.length === 0) return "unknown";
    return statuses.every((s) => TERMINAL_MISSION_STATUSES.has(s as MissionStatus)) ? "terminal" : "live";
  };
}

/**
 * `PI_HOUSEKEEPING`: acts only for an explicit `1|true|on|yes`; `0|false|off|no`
 * disables; unset, empty, `dry-run` or anything unknown only reports.
 * Owner rule 2026-10-30: "we can't lose data due to sweeps".
 */
export function housekeepingMode(env: Record<string, string | undefined> = process.env): "on" | "off" | "dry-run" {
  const raw = env.PI_HOUSEKEEPING?.trim().toLowerCase();
  if (raw === undefined) return "dry-run";
  if (/^(1|true|on|yes)$/.test(raw)) return "on";
  if (/^(0|false|off|no)$/.test(raw)) return "off";
  return "dry-run";
}

/**
 * When the owning mission durably ended (epoch ms): the EARLIEST of the sources that know it, so a
 * disagreement keeps more worktrees, never fewer. null when no source has a timestamp.
 */
export function missionTerminalAt(
  store: MissionLookup | null | undefined,
  durableEndedAt: Readonly<Record<string, string>> = {},
): (owner: WorktreeOwner) => number | null {
  return (owner) => {
    const missionId = owner.missionId ?? (owner.taskId ? store?.getTask(owner.taskId)?.mission_id : undefined);
    if (!missionId) return null;
    const mission = store?.getMission(missionId);
    const times = [mission?.completed_at ?? mission?.updated_at, durableEndedAt[missionId]]
      .filter((t): t is string => typeof t === "string")
      .map((t) => Date.parse(t))
      .filter(Number.isFinite);
    return times.length > 0 ? Math.min(...times) : null;
  };
}

export interface GcPlan {
  dryRun: boolean;
  /** Present for `--purge-trash`: purge trash instead of sweeping. */
  purge?: { olderThanDays: number };
  /** Read-only listing of unmarked legacy worktrees and Rust cache generations (`--adopt-preview`). */
  adoptPreview?: boolean;
  note?: string;
}

/**
 * `/gc` arguments. It previews by default; only an explicit `--apply` acts.
 * `--dry-run` is accepted as a no-op alias and wins over `--apply`.
 * `--purge-trash [--older-than <days>]` lists (or, with `--apply`, permanently deletes) trashed
 * worktrees and Rust caches older than <days> (default 14, minimum 7); it never sweeps. Any other
 * token is unknown and makes the command fall back to a preview, with a note.
 */
export function gcPlan(args: string): GcPlan {
  const argv = (args ?? "").trim().split(/\s+/).filter(Boolean);
  const unknown: string[] = [];
  let purge = false;
  let days: number = DEFAULT_PURGE_OLDER_THAN_DAYS;
  let daysProblem: string | undefined;
  let sawOlderThan = false;
  let adoptPreview = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--apply" || a === "--dry-run") continue;
    if (a === "--purge-trash") purge = true;
    else if (a === "--adopt-preview") adoptPreview = true;
    else if (a === "--older-than" || a.startsWith("--older-than=")) {
      sawOlderThan = true;
      const raw = a === "--older-than" ? argv[++i] : a.slice("--older-than=".length);
      const n = Number(raw);
      if (raw === undefined || raw === "" || !Number.isFinite(n) || n < MIN_PURGE_OLDER_THAN_DAYS) {
        daysProblem = `--older-than needs at least ${MIN_PURGE_OLDER_THAN_DAYS} days (got ${raw ?? "nothing"}): nothing will be purged`;
      } else days = n;
    } else unknown.push(a);
  }
  const apply = argv.includes("--apply") && !argv.includes("--dry-run");
  if (unknown.length > 0) {
    return {
      dryRun: true,
      note: `unknown argument(s) ${unknown.join(", ")}: showing a preview instead; use \`/gc --apply\` alone to act`,
    };
  }
  if (daysProblem) return { dryRun: true, note: daysProblem };
  if (adoptPreview && (purge || apply)) {
    return {
      dryRun: true,
      note: "--adopt-preview is a read-only listing and takes no other arguments: showing a preview instead",
    };
  }
  if (adoptPreview) return { dryRun: true, adoptPreview: true };
  if (!purge && sawOlderThan) {
    return { dryRun: true, note: "--older-than only applies to --purge-trash: showing a preview instead" };
  }
  if (purge && !apply) {
    return {
      dryRun: true,
      purge: { olderThanDays: days },
      note: "purging trash needs --apply; listing what it would purge",
    };
  }
  return purge ? { dryRun: false, purge: { olderThanDays: days } } : { dryRun: !apply };
}

export interface HousekeepingResult {
  worktrees: JanitorReport | null;
  rustCache: RustCacheSweepReport;
}

export async function runHousekeeping(opts: {
  cwd: string;
  missions?: MissionLookup | null;
  dryRun?: boolean;
  /** Aborting kills in-flight git children and rejects with the abort reason. */
  signal?: AbortSignal;
}): Promise<HousekeepingResult> {
  const { signal } = opts;
  const repo = await GitRepo.open(opts.cwd, signal);
  signal?.throwIfAborted();
  // Durable facts include missions run by other pi processes on this worktree.
  const durable = await discoverMissionHandover(opts.cwd).catch(() => null);
  signal?.throwIfAborted();
  const worktrees = repo
    ? await sweepWorktrees({
        repo,
        ownerLiveness: missionOwnerLiveness(opts.missions, durable?.statuses),
        ownerTerminalAt: missionTerminalAt(opts.missions, durable?.endedAt),
        dryRun: opts.dryRun,
      })
    : null;
  signal?.throwIfAborted();
  // Target dirs of every worktree still registered (and the primary checkout) are never swept.
  const liveTargetDirs = new Set<string>();
  if (repo) {
    for (const path of [repo.root, ...(await repo.listLinkedWorktrees()).map((w) => w.path)]) {
      const dir = await rustTargetDir(path).catch(() => null);
      if (dir) liveTargetDirs.add(dir);
    }
  }
  const rustCache = await sweepRustCache({ dryRun: opts.dryRun, liveTargetDirs });
  return { worktrees, rustCache };
}

export interface AdoptPreview {
  worktrees: UnmarkedWorktreeRow[];
  rustCache: Array<{ path: string; idleDays: number; reason: string; command: string | null }>;
}

/** `/gc --adopt-preview`: READ-ONLY listing of legacy unmarked worktrees and Rust generations. Adopts and writes nothing. */
export async function runAdoptPreview(opts: { cwd: string; missions?: MissionLookup | null }): Promise<AdoptPreview> {
  const repo = await GitRepo.open(opts.cwd);
  const durable = await discoverMissionHandover(opts.cwd).catch(() => null);
  const worktrees = repo
    ? await previewUnmarkedWorktrees({
        repo,
        ownerLiveness: missionOwnerLiveness(opts.missions, durable?.statuses),
        ownerTerminalAt: missionTerminalAt(opts.missions, durable?.endedAt),
      })
    : [];
  const sweep = await sweepRustCache({ dryRun: true });
  const maxIdle = rustCacheMaxAgeMs() / 86_400_000;
  const rustCache = sweep.kept
    .filter((k) => /ownership marker/.test(k.reason))
    .map((k) => ({
      path: k.path,
      idleDays: k.idleDays,
      reason: k.reason,
      command: k.idleDays >= maxIdle ? `rm -rf ${shellQuote(k.path)}` : null,
    }));
  return { worktrees, rustCache };
}

export function describeAdoptPreview(p: AdoptPreview): string[] {
  const lines = [
    `${p.worktrees.length} unmarked worktree(s), ${p.rustCache.length} unmarked Rust cache generation(s). Read-only: nothing was changed or adopted; adoption is a deliberate future step.`,
  ];
  for (const w of p.worktrees) {
    lines.push(
      `  worktree ${w.path} [branch ${w.branch ?? "detached"}] owner=${w.ownerStatus} ${w.clean === null ? "state unknown" : w.clean ? "clean" : "dirty"}, ${w.ignored.length} ignored, last activity ${w.lastActivity ?? "unknown"}`,
      `    ${w.markerProblem}`,
      `    ${w.command ? `to remove (review first): ${w.command}` : "keep"} (${w.note})`,
    );
  }
  for (const r of p.rustCache) {
    lines.push(
      `  rust cache ${r.path} idle ${r.idleDays} d`,
      `    ${r.command ? `derived output. This rm ignores liveness: first confirm with \`git worktree list\` that no worktree still uses it and that no build is running, then: ${r.command}` : "keep (recently used)"}`,
    );
  }
  return lines;
}

export interface TrashPurgeResult {
  worktreeTrash: TrashPurgeReport;
  rustCacheTrash: TrashPurgeReport | null;
  rustCacheRefused?: string;
  /** Unmarked `.pi-eng-trash` orphans beside the repository: listed only; never deleted. */
  orphanTrash?: TrashPurgeReport;
}

/** `/gc --purge-trash`: the only code path that deletes anything a sweep moved to the trash. */
export async function runTrashPurge(opts: {
  olderThanDays: number;
  apply: boolean;
  /** Repository whose sibling `.pi-eng-trash` orphans are listed (never deleted). */
  cwd?: string;
  env?: Record<string, string | undefined>;
}): Promise<TrashPurgeResult> {
  const env = opts.env ?? process.env;
  const repo = opts.cwd ? await GitRepo.open(opts.cwd) : null;
  const linked = repo ? await repo.listLinkedWorktrees() : [];
  const trees = repo ? [repo.root, ...linked.map((w) => w.path)] : [];
  let worktreeTrash: TrashPurgeReport;
  try {
    const root = defaultTrashRoot(env);
    const problem = (await trashRootInsideProblem(root, trees)) ?? (await symlinkedRootProblem(root));
    worktreeTrash = problem
      ? { purged: [], skipped: [{ path: root, reason: problem }], dryRun: !opts.apply }
      : await purgeTrash(root, opts);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    worktreeTrash = {
      purged: [],
      skipped: [{ path: env.PI_TRASH_DIR ?? "(trash root)", reason }],
      dryRun: !opts.apply,
    };
  }
  let orphanTrash: TrashPurgeReport | undefined;
  if (repo) {
    orphanTrash = await listOrphanTrash(dirname(repo.root), {
      olderThanDays: opts.olderThanDays,
      registeredPaths: new Set(linked.map((w) => w.path)),
    });
  }
  if (!rustCacheEnabled(env)) return { worktreeTrash, rustCacheTrash: null, orphanTrash };
  const root = rustCacheRoot(env);
  // Read-only: a purge or its preview never marks, adopts or chmods a cache root.
  if (!(await hasRootMarker(root))) {
    return {
      worktreeTrash,
      rustCacheTrash: null,
      orphanTrash,
      rustCacheRefused: `${root} is not a marked pi-engineering Rust cache (no .pi-eng-rust-cache-root); its .trash is not purged`,
    };
  }
  return { worktreeTrash, rustCacheTrash: await purgeTrash(join(root, ".trash"), opts), orphanTrash };
}

export function describeTrashPurge(result: TrashPurgeResult, dryRun: boolean): string[] {
  const verb = dryRun ? "would purge" : "purged";
  const lines: string[] = [];
  for (const [label, r] of [
    ["worktree trash", result.worktreeTrash],
    ["Rust cache trash", result.rustCacheTrash],
    ["unmarked .pi-eng-trash orphans", result.orphanTrash ?? null],
  ] as const) {
    if (!r) continue;
    lines.push(`${label}: ${verb} ${r.purged.length}, skipped ${r.skipped.length}`);
    for (const p of r.purged) lines.push(`  ${verb} ${p.path} (trashed ${p.ageDays} d ago)`);
    for (const k of r.skipped) lines.push(`  skipped ${k.path} — ${k.reason}`);
  }
  if (result.rustCacheRefused) lines.push(`Rust cache trash not touched: ${result.rustCacheRefused}`);
  return lines;
}

/** Lines worth telling the operator; empty when nothing happened. */
export function describeHousekeeping(result: HousekeepingResult, opts: { verbose?: boolean } = {}): string[] {
  const lines: string[] = [];
  const wt = result.worktrees;
  if (wt && (wt.reclaimed.length > 0 || wt.failed.length > 0 || opts.verbose)) {
    lines.push(describeJanitorReport(wt));
    if (opts.verbose) {
      for (const r of wt.reclaimed)
        lines.push(`  ${wt.dryRun ? "would move to the trash" : "moved to the trash"} ${r.path} — ${r.reason}`);
      for (const k of wt.kept) lines.push(`  kept ${k.path} — ${k.reason}`);
    }
    for (const f of wt.failed) lines.push(`  failed ${f.path}: ${f.error}`);
  }
  const rc = result.rustCache;
  if (rc.refused) lines.push(`Rust cache sweep refused: ${rc.refused}`);
  if (rc.trashed.length > 0 || (opts.verbose && rc.kept.length > 0)) {
    const verb = rc.dryRun ? "would move to the trash" : "moved to the trash";
    lines.push(
      `${verb} ${rc.trashed.length} unused Rust target cache${rc.trashed.length === 1 ? "" : "s"}, ${rc.kept.length} kept`,
    );
    if (opts.verbose) {
      for (const r of rc.trashed) lines.push(`  ${verb} ${r.path} (idle ${r.idleDays} d)`);
      for (const k of rc.kept) lines.push(`  kept ${k.path} — ${k.reason}`);
    }
  }
  return lines;
}
