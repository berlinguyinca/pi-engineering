/**
 * `pi-engineering missions list|why|compact-leases` — read the missions kept on this machine. Missions are retired, so
 * nothing here starts, resumes or cancels one.
 *
 *   missions list   [--repo-id ID] [--created-after ISO] [--all] [--json]
 *     (no --store: every mission on this machine, across all runtime namespaces)
 *   missions list   --store <dir|orchestration.jsonl> [--repo-id ID] [--created-after ISO] [--all] [--json]
 *   missions why    [--json] <missionId>   (searches this machine)
 *   missions why    --store <dir|orchestration.jsonl> [--json] <missionId>
 *
 * Current runtimes import `orchestration.jsonl` once into a machine-local namespace, so a legacy file can lack later
 * missions; the command says so when that happened.
 */
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { JsonlEventStore } from "../platform/eventstore/jsonl.ts";
import { MIGRATIONS_FILE } from "../runtime/isolation/legacyMigration.ts";
import { resolveOrchestrationOverride, resolveStateRoot } from "../runtime/isolation/stateDir.ts";
import { compactLeaseEvents } from "./leaseCompaction.ts";
import { type MissionSelector, listMissions } from "./missionCancel.ts";
import { type MachineInventory, findMachineMission, listMachineMissions } from "./missionInventory.ts";
import { MissionStore } from "./missionStore.ts";
import { explainMission, formatMissionWhy } from "./missionWhy.ts";

export interface MissionsCliOptions {
  write?: (text: string) => void;
  error?: (text: string) => void;
  now?: number;
  /** Environment used to locate runtime namespaces (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
}

const USAGE =
  "usage: pi-engineering missions list [--repo-id ID] [--created-after ISO] [--all] [--json]   (this machine)\n" +
  "       pi-engineering missions list --store <dir|orchestration.jsonl> [--repo-id ID] [--created-after ISO] [--all] [--json]\n" +
  "       pi-engineering missions why [--json] <missionId>   (this machine)\n" +
  "       pi-engineering missions why --store <dir|orchestration.jsonl> [--json] <missionId>\n" +
  "       pi-engineering missions compact-leases --file <events/*.jsonl> [--apply] [--json]\n";

function values(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === flag) {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
      out.push(value);
      index++;
    }
  }
  return out;
}

async function storeFile(path: string): Promise<string> {
  const absolute = resolve(path);
  const info = await stat(absolute);
  const file = info.isDirectory() ? join(absolute, "orchestration.jsonl") : absolute;
  // Opening a missing file would create an empty store and report "no
  // missions" for a mistyped path; say what is wrong instead.
  if (!(await stat(file)).isFile()) throw new Error(`${file} is not an orchestration store file`);
  return file;
}

/**
 * The runtime namespace a legacy store was imported into, if any. A namespace
 * records each imported source path in its migrations file.
 */
async function importedInto(storePath: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const namespaces: string[] = [];
  const override = resolveOrchestrationOverride(env);
  if (override) namespaces.push(override);
  const worktrees = join(resolveStateRoot(env), "worktrees");
  try {
    for (const entry of await readdir(worktrees)) namespaces.push(join(worktrees, entry));
  } catch {
    // No runtime state on this machine yet.
  }
  // Records are keyed by the path the runtime saw; compare canonical paths.
  const canonical = (path: string) => realpath(path).catch(() => resolve(path));
  const target = await canonical(storePath);
  for (const namespace of namespaces) {
    let records: unknown;
    try {
      records = JSON.parse(await readFile(join(namespace, MIGRATIONS_FILE), "utf8"));
    } catch {
      continue; // No (readable) migrations file: nothing was imported there.
    }
    if (!records || typeof records !== "object" || Array.isArray(records)) continue;
    for (const source of Object.keys(records)) {
      if ((await canonical(source)) === target) return namespace;
    }
  }
  return null;
}

function formatInventory({ missions, namespaces }: MachineInventory): string {
  if (missions.length === 0) return `No matching missions in ${namespaces} store(s) on this machine.\n`;
  const lines: string[] = [];
  let folder: string | undefined;
  for (const row of missions) {
    if (row.repository !== folder) {
      folder = row.repository;
      lines.push(`${folder}${row.repositoryExists ? "" : "  (folder no longer exists)"}`);
    }
    lines.push(
      `  ${row.missionId}  ${row.status}${row.stopped ? " (stopped)" : ""}  created ${row.createdAt}  ${row.title}`,
    );
  }
  lines.push(`${missions.length} mission(s) in ${namespaces} store(s). Missions are retired and can only be read.`);
  return `${lines.join("\n")}\n`;
}

export async function runMissionsCommand(args: string[], options: MissionsCliOptions = {}): Promise<number> {
  const out = options.write ?? ((value: string) => process.stdout.write(value));
  const err = options.error ?? ((value: string) => process.stderr.write(value));
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === "compact-leases") {
    // Dry run unless --apply; --apply keeps the original as <file>.bak. Stop every session writing the log first.
    try {
      const [file] = values(rest, "--file");
      if (!file) throw new Error("--file is required");
      const report = await compactLeaseEvents(resolve(file), { apply: rest.includes("--apply") });
      out(
        rest.includes("--json")
          ? `${JSON.stringify(report, null, 2)}\n`
          : `${report.applied ? "Compacted" : "Would compact"} ${report.file}: lease events ${report.leaseEventsBefore} -> ${report.leaseEventsAfter}, lines ${report.linesBefore} -> ${report.linesAfter}, bytes ${report.bytesBefore} -> ${report.bytesAfter}; replayed state ${report.stateIdentical ? "identical" : "DIFFERS (not applied)"}${report.backup ? `; original kept at ${report.backup}` : ""}\n${report.applied ? "" : "Re-run with --apply to rewrite the file.\n"}`,
      );
      return report.stateIdentical ? 0 : 1;
    } catch (error) {
      err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
      return 2;
    }
  }
  if (sub === "list" && !rest.includes("--store")) {
    try {
      const inventory = await listMachineMissions(
        {
          repoId: values(rest, "--repo-id")[0],
          createdAfter: values(rest, "--created-after")[0],
          includeTerminal: rest.includes("--all"),
        },
        options.env ?? process.env,
      );
      out(rest.includes("--json") ? `${JSON.stringify(inventory, null, 2)}\n` : formatInventory(inventory));
      for (const { namespace, error } of inventory.unreadable) err(`could not read ${namespace}: ${error}\n`);
      return inventory.unreadable.length > 0 ? 1 : 0;
    } catch (error) {
      err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
      return 2;
    }
  }
  if (sub === "why" && !rest.includes("--store")) {
    const id = rest.find((arg) => !arg.startsWith("--"));
    if (!id) {
      err(`why requires a mission id\n${USAGE}`);
      return 2;
    }
    const { store, unreadable } = await findMachineMission(id, options.env ?? process.env);
    for (const { namespace, error } of store ? [] : unreadable) err(`could not read ${namespace}: ${error}\n`);
    if (!store) {
      err(`no mission ${id} on this machine; "pi-engineering missions list --all" shows every one\n`);
      return 1;
    }
    const why = explainMission(store, id, { now: options.now });
    out(rest.includes("--json") ? `${JSON.stringify(why, null, 2)}\n` : formatMissionWhy(why));
    return 0;
  }
  let selector: MissionSelector;
  let storePath: string;
  try {
    if (sub !== "list" && sub !== "why") throw new Error("unknown subcommand");
    const [store] = values(rest, "--store");
    if (!store) throw new Error("--store is required");
    storePath = await storeFile(store);
    selector = {
      repoId: values(rest, "--repo-id")[0],
      createdAfter: values(rest, "--created-after")[0],
      missionIds: values(rest, "--mission"),
      includeTerminal: rest.includes("--all"),
    };
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const json = rest.includes("--json");
  const whyId = sub === "why" ? rest.find((a, i) => !a.startsWith("--") && rest[i - 1] !== "--store") : undefined;
  if (sub === "why" && !whyId) {
    err(`why requires a mission id\n${USAGE}`);
    return 2;
  }
  const imported = await importedInto(storePath, options.env ?? process.env);
  if (imported) err(`note: ${storePath} is a legacy snapshot imported into ${imported}; it lacks later missions.\n`);

  let backend: JsonlEventStore;
  try {
    // Works while a session of an older version still holds the writer lock.
    backend = await JsonlEventStore.openReadOnly(storePath);
  } catch (error) {
    err(`cannot open ${storePath}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 3;
  }
  try {
    const store = MissionStore.open(backend);
    if (whyId) {
      const why = explainMission(store, whyId, { now: options.now });
      out(json ? `${JSON.stringify(why, null, 2)}\n` : formatMissionWhy(why));
      return 0;
    }
    const listed = listMissions(store, selector);
    out(
      json
        ? `${JSON.stringify(listed, null, 2)}\n`
        : listed.length === 0
          ? "No matching missions.\n"
          : `${listed
              .map(
                (row) =>
                  `${row.missionId}  ${row.status}${row.stopped ? " (stopped)" : ""}  created ${row.createdAt}  repo ${row.repoIds.join(",") || "unbound"}  ${row.title}`,
              )
              .join("\n")}\n`,
    );
    return 0;
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    backend.close();
  }
}
