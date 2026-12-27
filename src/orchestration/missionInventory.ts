/**
 * Every mission recorded on this machine, across all runtime namespaces.
 *
 * Reads the event streams only: nothing is opened for writing, so it is safe
 * beside live sessions.
 */
import { constants, accessSync, existsSync, readdirSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { JsonlEventStore } from "../platform/eventstore/jsonl.ts";
import { listStreamFiles, readMergedEvents } from "../runtime/isolation/SessionEventStore.ts";
import { resolveOrchestrationOverride, resolveStateRoot } from "../runtime/isolation/stateDir.ts";
import { type MissionListing, type MissionSelector, listMissions } from "./missionCancel.ts";
import { MissionStore } from "./missionStore.ts";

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

export async function listMachineMissions(
  selector: MissionSelector = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<MachineInventory> {
  const missions: MachineMission[] = [];
  const unreadable: MachineInventory["unreadable"] = [];
  const dirs = [...new Set(namespaces(env))];
  for (const namespace of dirs) {
    try {
      const eventsDir = join(namespace, "events");
      // readMergedEvents reads what it cannot open as empty; say so instead.
      readdirSync(eventsDir);
      for (const file of listStreamFiles(eventsDir)) accessSync(join(eventsDir, file), constants.R_OK);
      const backend = JsonlEventStore.inMemory();
      await backend.appendAll(readMergedEvents(eventsDir));
      const store = MissionStore.open(backend);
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
