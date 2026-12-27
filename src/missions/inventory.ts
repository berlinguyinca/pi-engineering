/**
 * Every mission recorded on this machine, across all runtime namespaces.
 *
 * Reads the event streams only: nothing is opened for writing, so it is safe
 * beside live sessions.
 */
import { constants, accessSync, existsSync, readdirSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { listStreamFiles, readMergedEvents } from "../runtime/isolation/SessionEventStore.ts";
import { resolveOrchestrationOverride, resolveStateRoot } from "../runtime/isolation/stateDir.ts";
import { OldMissions } from "./OldMissions.ts";
import type { MissionStatus } from "./types.ts";

const TERMINAL: ReadonlySet<MissionStatus> = new Set(["COMPLETE", "FAILED", "CANCELED"]);

export interface MissionSelector {
  /** Workspace-manifest repository id the mission must be bound to. */
  repoId?: string;
  /** Only missions created strictly after this instant (ISO-8601). */
  createdAfter?: string;
  /** Explicit mission ids; combined with the other filters by AND. */
  missionIds?: string[];
  /** Include finished missions. */
  includeTerminal?: boolean;
}

export interface MissionListing {
  missionId: string;
  status: MissionStatus;
  createdAt: string;
  repoIds: string[];
  title: string;
  terminal: boolean;
  stopped: boolean;
  resumeCondition: string | null;
}

function missionRepoIds(store: OldMissions, missionId: string): string[] {
  return [...new Set(store.getWorkspaceManifest(missionId)?.repositories.map((repository) => repository.repoId) ?? [])];
}

function currentStop(store: OldMissions, missionId: string) {
  const generation = store.listMissionResumptions(missionId).at(-1)?.generation ?? 0;
  return store
    .listMissionStops(missionId)
    .filter((stop) => stop.resumptionGeneration === generation)
    .at(-1);
}

export function listMissions(store: OldMissions, selector: MissionSelector = {}): MissionListing[] {
  const after = selector.createdAfter ? Date.parse(selector.createdAfter) : null;
  if (after !== null && !Number.isFinite(after)) throw new Error(`invalid createdAfter ${selector.createdAfter}`);
  const ids = selector.missionIds?.length ? new Set(selector.missionIds) : null;
  return store
    .listMissions()
    .filter((mission) => (ids ? ids.has(mission.mission_id) : true))
    .filter((mission) => (after === null ? true : Date.parse(mission.created_at) > after))
    .filter((mission) => (selector.repoId ? missionRepoIds(store, mission.mission_id).includes(selector.repoId) : true))
    .filter((mission) => selector.includeTerminal || !TERMINAL.has(mission.status))
    .map((mission) => {
      const stop = currentStop(store, mission.mission_id);
      return {
        missionId: mission.mission_id,
        status: mission.status,
        createdAt: mission.created_at,
        repoIds: missionRepoIds(store, mission.mission_id),
        title: mission.title.split("\n")[0]!.slice(0, 120),
        terminal: TERMINAL.has(mission.status),
        stopped: !!stop,
        resumeCondition: stop?.resumeCondition ?? null,
      };
    });
}

export interface MachineMission extends MissionListing {
  /** Folder the mission works on. */
  repository: string;
  /** False when that folder no longer exists. */
  repositoryExists: boolean;
  /** Runtime namespace that holds the mission's events. */
  namespace: string;
}

export interface MachineInventory {
  missions: MachineMission[];
  namespaces: number;
  /** Namespaces that could not be read: the listing is incomplete when there are any. */
  unreadable: { namespace: string; error: string }[];
}

function children(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Same name as the temporary fallback in RuntimeBinding. */
function uid(): string {
  try {
    return String(userInfo().uid);
  } catch {
    return "user";
  }
}

/** Namespaces that hold event streams: per worktree, per session (fallback) and the override. */
function namespaces(env: NodeJS.ProcessEnv): string[] {
  const root = resolveStateRoot(env);
  const override = resolveOrchestrationOverride(env);
  return [
    ...(override ? [override] : []),
    ...children(join(root, "worktrees")),
    ...children(join(root, "sessions")),
    ...children(join(tmpdir(), `pi-engineering-${uid()}`, "sessions")),
  ].filter((dir) => existsSync(join(dir, "events")));
}

function readNamespace(namespace: string): OldMissions {
  const eventsDir = join(namespace, "events");
  // readMergedEvents reads what it cannot open as empty; say so instead.
  readdirSync(eventsDir);
  for (const file of listStreamFiles(eventsDir)) accessSync(join(eventsDir, file), constants.R_OK);
  return OldMissions.fromEvents(readMergedEvents(eventsDir));
}

/** The history that holds a mission, wherever on this machine it ran, and the namespaces that could not be read. */
export async function findMachineMission(
  missionId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ store: OldMissions | null; unreadable: MachineInventory["unreadable"] }> {
  const unreadable: MachineInventory["unreadable"] = [];
  for (const namespace of new Set(namespaces(env))) {
    try {
      const store = readNamespace(namespace);
      if (store.getMission(missionId)) return { store, unreadable };
    } catch (error) {
      unreadable.push({ namespace, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { store: null, unreadable };
}

export async function listMachineMissions(
  selector: MissionSelector = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<MachineInventory> {
  const missions: MachineMission[] = [];
  const unreadable: MachineInventory["unreadable"] = [];
  const dirs = [...new Set(namespaces(env))];
  for (const namespace of dirs) {
    try {
      const store = readNamespace(namespace);
      for (const row of listMissions(store, selector)) {
        const repository =
          store.getWorkspaceManifest(row.missionId)?.repositories[0]?.canonicalRoot ??
          store.getMission(row.missionId)!.repository;
        missions.push({ ...row, repository, repositoryExists: existsSync(repository), namespace });
      }
    } catch (error) {
      unreadable.push({ namespace, error: error instanceof Error ? error.message : String(error) });
    }
  }
  missions.sort((a, b) => a.repository.localeCompare(b.repository) || a.createdAt.localeCompare(b.createdAt));
  return { missions, namespaces: dirs.length, unreadable };
}
