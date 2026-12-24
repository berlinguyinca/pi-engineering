/**
 * RuntimeLoader: give every generation a unique module identity (spec §7, §32).
 *
 * A `?generation=N` query re-evaluates only the ENTRY module; its relative
 * imports stay cached under both Node ESM and Pi's jiti loader (measured, see
 * the notes doc). So a generation is imported from its own immutable
 * directory: a snapshot of the runtime source. Every module URL in that
 * directory is new, so every module is fresh.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, readdir, readlink, rm, stat, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { withoutInjectedConfig } from "../../git/gitEnvironment.ts";
import { SourceCache } from "../../update/gitSource.ts";
import { RUNTIME_BUNDLE } from "./bundleFile.ts";
import { type EngineeringRuntimeModule, HOST_SUPPORTED_RUNTIME_APIS, isEngineeringRuntimeModule } from "./contract.ts";
import { publishHostModules } from "./hostModules.ts";

/** Top-level entries never copied into a generation snapshot. */
const SNAPSHOT_EXCLUDE = new Set([".git", "node_modules", ".pi-eng", ".omc", "test", "docs", "coverage", "dist"]);

export interface RuntimeSource {
  /** Directory holding the runtime code (a checkout, an installed version, a snapshot). */
  root: string;
  /** Entry module, relative to root. */
  entry: string;
  version: string;
  commit: string | null;
  /** Export this exact Git tree instead of copying a mutable checkout. */
  snapshotCommit?: string;
  /** "package" | "installed:<id>" | "baseline" ... for diagnostics. */
  label: string;
  /** Import straight from `root` (no snapshot). Only safe for the first load of a directory. */
  direct?: boolean;
  /**
   * For a `direct` source: an immutable copy of `root` taken before it was
   * imported. A mutable checkout may be edited after loading, so rolling back
   * to "the code that ran" must use this copy, not `root`.
   */
  rollbackRoot?: string;
}

export class RuntimeLoadError extends Error {
  readonly stage: "snapshot" | "import" | "contract" | "api";
  constructor(stage: RuntimeLoadError["stage"], message: string) {
    super(message);
    this.name = "RuntimeLoadError";
    this.stage = stage;
  }
}

/**
 * Copy `sourceRoot` into a fresh directory under `generationsDir` and link its
 * dependencies. Returns the snapshot directory.
 */
export async function snapshotRuntimeSource(
  sourceRoot: string,
  generationsDir: string,
  label: string,
  commit?: string,
): Promise<string> {
  const safeLabel = label.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40);
  const dir = join(generationsDir, `${safeLabel}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`);
  await mkdir(generationsDir, { recursive: true });
  const root = resolve(sourceRoot);
  const dependencyParents = new Set([""]);
  try {
    if (commit) {
      // The repository is named by `root`, so the environment must not be able to
      // name it instead: `GIT_DIR` beats `-C`, and the git dir printed here is the
      // one the tree is exported from (issue #512).
      const gitDir = execFileSync("git", ["-C", root, "rev-parse", "--absolute-git-dir"], {
        timeout: 5000,
        encoding: "utf8",
        env: withoutInjectedConfig(process.env),
      }).trim();
      await new SourceCache(gitDir).exportTree(commit, dir);
      for (const excluded of SNAPSHOT_EXCLUDE) await rm(join(dir, excluded), { recursive: true, force: true });
    } else await copySource(root, dir, "", dependencyParents);
    await rejectEscapingLinks(dir, dir, root, commit ? dependencyParents : undefined);
    for (const parent of dependencyParents) await linkDependencies(join(root, parent), join(dir, parent));
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new RuntimeLoadError("snapshot", `could not snapshot ${root}: ${message(error)}`);
  }
  return dir;
}

/**
 * Copy one directory of the source. Every session start does this (the rollback
 * image of a checkout, the snapshot of an installed version), and `fs.cp` walks
 * the tree one awaited entry at a time: 0.5-0.8 s for this package against
 * about 30 ms here. Symlinks are copied as links; one escaping the source is
 * rejected by the caller.
 */
async function copySource(root: string, dir: string, rel: string, dependencyParents: Set<string>): Promise<void> {
  await mkdir(join(dir, rel), { recursive: true });
  const entries = await readdir(join(root, rel), { withFileTypes: true });
  // Settled, not raced: a copy still running after a rejection would recreate files in the directory the caller removes.
  const copies = await Promise.allSettled(
    entries.map(async (entry) => {
      if (rel === "" && SNAPSHOT_EXCLUDE.has(entry.name)) return;
      const path = join(rel, entry.name);
      const from = join(root, path);
      if (entry.name === "node_modules" && (await stat(from)).isDirectory()) {
        dependencyParents.add(rel);
        return;
      }
      if (entry.name.endsWith(".zip")) return;
      if (entry.isDirectory()) await copySource(root, dir, path, dependencyParents);
      else if (entry.isSymbolicLink()) await symlink(await readlink(from), join(dir, path));
      else if (entry.isFile()) await copyFile(from, join(dir, path));
      else throw new Error(`${path} is not a file, directory or symlink`);
    }),
  );
  const failed = copies.find((c) => c.status === "rejected");
  if (failed) throw failed.reason;
}

/**
 * Refuse a snapshot containing a symlink that resolves outside the source tree
 * (judged from where the link sits in the source): the snapshot would import
 * code that is neither the source nor immutable.
 */
async function rejectEscapingLinks(
  dir: string,
  snapshotRoot: string,
  sourceRoot: string,
  dependencyParents?: Set<string>,
): Promise<void> {
  // Git exports omit ignored dependency trees. Discover their parents only in
  // the exported code, so services absent from that commit stay absent.
  dependencyParents?.add(relative(snapshotRoot, dir));
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await readlink(path);
      const inSource = join(sourceRoot, relative(snapshotRoot, dirname(path)));
      const resolved = isAbsolute(target) ? resolve(target) : resolve(inSource, target);
      if (resolved !== sourceRoot && !resolved.startsWith(sourceRoot + sep)) {
        throw new Error(`symlink ${relative(snapshotRoot, path)} -> ${target} escapes the source tree`);
      }
    } else if (entry.isDirectory()) {
      await rejectEscapingLinks(path, snapshotRoot, sourceRoot, dependencyParents);
    }
  }
}

/** Share installed dependency directories only after snapshot code links pass validation. */
async function linkDependencies(sourceRoot: string, snapshotDir: string): Promise<void> {
  const nm = join(sourceRoot, "node_modules");
  // Preserve any tracked/copied entry (including ordinary files named node_modules).
  if (existsSync(join(snapshotDir, "node_modules")) || !existsSync(nm) || !(await stat(nm)).isDirectory()) return;
  await symlink(realpathSync(nm), join(snapshotDir, "node_modules"), "dir");
}

/** Import a runtime entry with a unique identity and verify its contract. */
export async function importRuntimeModule(
  dir: string,
  entry: string,
  generation: number,
  supported: readonly number[] = HOST_SUPPORTED_RUNTIME_APIS,
  freshSnapshot = false,
): Promise<EngineeringRuntimeModule> {
  const entryPath = resolve(dir, entry);
  if (!entryPath.startsWith(resolve(dir) + sep)) {
    throw new RuntimeLoadError("import", `runtime entry ${entry} escapes ${dir}`);
  }
  const url = pathToFileURL(entryPath);
  url.searchParams.set("generation", String(generation));
  let mod: unknown;
  try {
    // Each installed snapshot has a new path. Pi's transpiler therefore misses its
    // cache for every file. Use native stripping for the bundled erasable TS graph.
    // Older generations lack the helper and keep Pi's aliases and syntax support.
    // Use the snapshot's own helper so host installs under node_modules also work.
    if (
      // Direct checkouts can be opened by multiple sessions. Native imports would
      // share their transitive module state despite the entry URL query.
      freshSnapshot &&
      process.features.typescript &&
      process.features.require_module &&
      entry === "src/runtime/host/runtimeEntry.ts" &&
      !entryPath.split(sep).includes("node_modules") &&
      existsSync(join(dirname(entryPath), "nativeImport.ts")) &&
      existsSync(join(dir, "node_modules", "@earendil-works", "pi-coding-agent"))
    ) {
      const native: typeof import("./nativeImport.ts") = createRequire(entryPath)("./nativeImport.ts");
      mod = (await importBundle(dir, native.importGeneration)) ?? (await native.importGeneration(url.href));
    } else mod = await import(url.href);
  } catch (error) {
    throw new RuntimeLoadError("import", `could not import ${entryPath}: ${message(error)}`);
  }
  const candidate = (mod as { default?: unknown }).default;
  const resolved = isEngineeringRuntimeModule(mod)
    ? mod
    : isEngineeringRuntimeModule(candidate)
      ? candidate
      : undefined;
  if (!resolved) {
    throw new RuntimeLoadError("contract", `${entryPath} does not export runtimeApi + createRuntime`);
  }
  if (!supported.includes(resolved.runtimeApi)) {
    throw new RuntimeLoadError(
      "api",
      `runtime API ${resolved.runtimeApi} is not supported by this host (supports ${supported.join(", ")})`,
    );
  }
  return resolved;
}

/**
 * The snapshot's one-file build, or undefined to load its sources (no bundle,
 * turned off, or it does not import). Update validation sets "strict", so that
 * a build that does not import is reported there instead of hidden by the fallback.
 */
async function importBundle(dir: string, load: (url: string) => Promise<unknown>): Promise<unknown> {
  const bundle = join(dir, RUNTIME_BUNDLE);
  if (process.env.PI_ENGINEERING_BUNDLE === "0" || !existsSync(bundle)) return undefined;
  try {
    await publishHostModules();
    return await load(pathToFileURL(bundle).href);
  } catch (error) {
    if (process.env.PI_ENGINEERING_BUNDLE === "strict") throw error;
    process.stderr.write(`[pi-engineering] runtime bundle not used, loading sources: ${message(error)}\n`);
    return undefined;
  }
}

/** Load a source: snapshot unless `direct`, then import. */
export async function loadRuntimeSource(
  source: RuntimeSource,
  generationsDir: string,
  generation: number,
  supported?: readonly number[],
): Promise<{ module: EngineeringRuntimeModule; dir: string }> {
  const dir = source.direct
    ? resolve(source.root)
    : await snapshotRuntimeSource(source.root, generationsDir, `g${generation}`, source.snapshotCommit);
  try {
    const module = await importRuntimeModule(dir, source.entry, generation, supported, !source.direct);
    return { module, dir };
  } catch (error) {
    if (!source.direct) await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Remove generation snapshots except `keep` (absolute paths). Code a loaded
 * generation may still import lazily must stay on disk, so callers keep the
 * active and previous generation directories.
 */
export async function pruneGenerationSnapshots(generationsDir: string, keep: Iterable<string>): Promise<string[]> {
  if (!existsSync(generationsDir)) return [];
  const kept = new Set([...keep].map((p) => resolve(p)));
  const removed: string[] = [];
  for (const name of await readdir(generationsDir)) {
    const full = resolve(generationsDir, name);
    if (kept.has(full)) continue;
    const info = await stat(full).catch(() => null);
    if (!info?.isDirectory()) continue;
    await rm(full, { recursive: true, force: true });
    removed.push(full);
  }
  return removed;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
