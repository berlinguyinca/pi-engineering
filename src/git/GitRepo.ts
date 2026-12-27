import { createHash, randomUUID } from "node:crypto";
import { type Dirent, existsSync, realpathSync } from "node:fs";
import {
  access,
  appendFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { ExclusiveFileLock } from "../platform/eventstore/fileLock.ts";
import { compactStamp } from "../runtime/rotateFile.ts";
import { emitTelemetry } from "../telemetry/sink.ts";
import { readOwnerMarker, writeOwnerMarker } from "./ownerMarker.ts";
import { discoverRepo, safeGit } from "./safeGit.ts";
import { shortHash } from "./shortHash.ts";
import { shellQuote } from "./trashStore.ts";
import { removalBlockers } from "./worktreeSafety.ts";

export { shortHash };

/** Cap on distinct paths in the kept-worktrees list; beyond it new ones are only reported. */
const MAX_KEPT_RECORDS = 1000;

export interface WorktreeInfo {
  path: string;
  branch: string;
}

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

export class GitQueryError extends Error {
  readonly code = "GIT_QUERY_FAILED";
  readonly operation: string;
  readonly args: readonly string[];
  readonly exitCode: number;

  constructor(operation: string, args: readonly string[], exitCode: number, stderr: string) {
    super(`git ${operation} failed (exit ${exitCode}): ${stderr || "no diagnostic output"}`);
    this.name = "GitQueryError";
    this.operation = operation;
    this.args = args;
    this.exitCode = exitCode;
  }
}

export interface GitMutationGuard {
  assertAuthoritative(): void;
  repositoryIdentity?: { generation: number };
}

export interface WorktreeRemovalHooks {
  deleteBranch?: () => Promise<GitResult>;
  afterIntent?: () => Promise<void> | void;
  afterWorktreeRemoved?: () => Promise<void> | void;
  afterBranchDeleted?: () => Promise<void> | void;
}

export interface PendingBranchCleanup {
  missionId: string;
  repoId: string;
  path: string;
  branch: string;
  state: "intent" | "worktree_removed" | "branch_deleted";
  updatedAt: string;
}

export interface PendingBranchCleanupInventory {
  records: PendingBranchCleanup[];
  diagnostics: DurableRecordDiagnostic[];
}

export interface DurableRecordDiagnostic {
  file: string;
  reason: string;
  /** Where a failing record was moved (`quarantine/<name>`), when it was quarantined. */
  quarantinedTo?: string;
  /** True only for an unreadable record that names this mission; everything else is advisory. */
  blocking?: boolean;
}

const openCache = new Map<string, { at: number; top: string }>();
const DEFAULT_OPEN_TTL_MS = 10_000;

/** TTL for callers that opt into the open cache: `PI_ENG_GIT_OPEN_TTL_MS` (default 10s, 0 disables). */
export function openTtlMs(): number {
  const raw = process.env.PI_ENG_GIT_OPEN_TTL_MS;
  const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_OPEN_TTL_MS;
}

/** Drop remembered `GitRepo.open` answers (tests, or a caller that just removed/created a repository). */
export function forgetOpenCache(): void {
  openCache.clear();
}

/**
 * Verify git's answer to `rev-parse --path-format=absolute --git-common-dir`.
 *
 * safeGit runs git with `GIT_DIR`, `GIT_COMMON_DIR` and `GIT_WORK_TREE` pointed at Pi's shadow
 * administration state (see safeGit.ts). When that state and the repository are not represented by
 * the same path string, git resolves one against the other and the answer comes back with the
 * physical prefix applied twice — on macOS, where `/var` is a symlink to `/private/var`,
 * `/private/private/var/...` — a path that does not exist. Measured at 4ffa82f3: `commonDir()`
 * returned the doubled path while a plain `git -C <repo> rev-parse ...` in the same process returned
 * the right one. Two upstream commits fix that at the source — 61394da7 (#582) canonicalizes Pi's
 * state directory, 89e747c2 (#602) translates both spellings of the shadow so safeGit never hands
 * back a doubled path — and at their tip the doubled prefix no longer reproduces. Neither guards the
 * consumer: `commonDir()` had no way to notice an answer that names nothing, so a regression of
 * either fix surfaces downstream, not here. It matters because everything derived from the answer —
 * the administration lock directory, the candidate state directory, the checkpoint journal — fails
 * its mkdir with ENOENT, and `withWorktreeSection` reads ENOENT as "the other process's lock is not
 * there yet" and queues until `promotionWait.ceilingMs`: measured at 4ffa82f3, one lookup cost the
 * whole ceiling and an integration file had to be killed at 240 s without settling.
 *
 * A reported directory that exists is returned untouched: it is usually Pi's shadow common dir,
 * which only git knows. A reported path that does not exist is replaced by the layout resolved from
 * the filesystem — the same realpath'd discovery Pi uses to decide what it may touch. When neither
 * resolves, the error names the impossible path rather than letting a caller mkdir it.
 *
 * Landed from PR #616 as unit X08, on its own so `main` gets the consumer-side guard without the
 * 941-file evidence tree that rode with it.
 */
export async function resolveCommonDir(reported: string, repoRoot: string): Promise<string> {
  const present = async (path: string): Promise<boolean> => {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      // Only ENOENT/ENOTDIR mean absent; EACCES, ESTALE, EIO ... say nothing about the layout and
      // must not be mistaken for a path that git invented.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  };
  if (await present(reported)) return reported;
  // Discovery reads the filesystem too, and an EACCES/ESTALE/EIO there says nothing about the layout:
  // report it as what it is, with what git had answered, rather than as "resolves to nothing usable".
  try {
    const layout = discoverRepo(repoRoot);
    if (layout !== null && layout !== "invalid" && (await present(layout.commonDir))) return layout.commonDir;
  } catch (error) {
    throw new Error(
      `git reported the common directory ${reported}, which does not exist, and resolving the layout under ${repoRoot} failed: ${(error as Error).message}`,
      { cause: error },
    );
  }
  throw new Error(
    `git reported the common directory ${reported}, which does not exist, and the layout under ${repoRoot} resolves to nothing usable; the repository's git administration state is unreachable`,
  );
}

/**
 * Minimal Git repository provider (spec §7 `git/`, §13.3 worktree isolation).
 *
 * The core runtime talks to git through this small surface. It does not replace
 * git; it wraps the commands the vertical slice needs: repo detection, worktree
 * creation, diff capture, commit, and status.
 */

export class GitRepo {
  private readonly cwd: string;
  private readonly repoRoot: string;

  // Serializes worktree-admin mutations (`git worktree add/remove`, admin-dir
  // cleanup) per repo instance. Git's worktree admin directory is not safe
  // under concurrent `add` within one process: one creation can read a
  // sibling's half-written `.git/worktrees/<name>/commondir` ("failed to read
  // ... commondir: Success") or a stale entry before the sibling finishes.
  // Candidate isolation documents creation as safe to run concurrently, so we
  // make that contract hold here rather than leaving it to git's racy admin
  // handling.
  private worktreeLock: Promise<void> = Promise.resolve();

  /** Aborting kills in-flight git children started through `git()`. */
  private signal: AbortSignal | undefined;

  private constructor(cwd: string, repoRoot: string) {
    this.cwd = cwd;
    this.repoRoot = repoRoot;
  }

  /** Run `fn` while no other worktree-admin mutation is in flight on this repo. */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.worktreeLock.then(fn, fn);
    this.worktreeLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Returns a GitRepo if `cwd` is inside a git work tree, else null.
   *
   * Uncached by default: security-relevant callers (binding TOCTOU checks, janitor, orchestrator) must see the
   * repository as it is now. A periodic, advisory caller (the presence poll) may pass `{ cacheMs }`: the toplevel is
   * then remembered for that long, keyed on realpath(cwd), and a hit is revalidated with a stat of `<top>/.git`
   * (a deleted or moved repository misses at once). An aborted signal never uses the cache. Only positive answers are
   * remembered, and a fresh GitRepo is built each time (no shared state).
   */
  static async open(cwd: string, signal?: AbortSignal, opts: { cacheMs?: number } = {}): Promise<GitRepo | null> {
    const ttl = opts.cacheMs ?? 0;
    let cacheKey: string | undefined;
    if (ttl > 0 && !signal?.aborted) {
      try {
        cacheKey = realpathSync(cwd);
      } catch {
        cacheKey = undefined;
      }
    }
    const hit = cacheKey !== undefined ? openCache.get(cacheKey) : undefined;
    if (hit && Date.now() - hit.at < ttl && existsSync(join(hit.top, ".git"))) {
      const repo = new GitRepo(cwd, hit.top);
      repo.signal = signal;
      return repo;
    }
    try {
      // Resolve the actual repository toplevel so a caller in a subdirectory
      // (e.g. <repo>/src) still treats the whole repo as its root.
      const top = await safeGit(["rev-parse", "--show-toplevel"], {
        cwd,
        trust: "operator",
        timeoutMs: 120_000,
        ...(signal ? { signal } : {}),
      });
      if (top.code !== 0 || !top.stdout.trim()) return null;
      const stdout = top.stdout;
      const repo = new GitRepo(cwd, stdout.trim());
      repo.signal = signal;
      await repo.git(["rev-parse", "--is-inside-work-tree"]);
      if (cacheKey !== undefined) {
        if (openCache.size >= 256) openCache.delete(openCache.keys().next().value as string);
        openCache.set(cacheKey, { at: Date.now(), top: stdout.trim() });
      }
      return repo;
    } catch {
      return null;
    }
  }

  private async git(
    args: string[],
    opts: { timeout?: number; preserveStdout?: boolean; env?: Record<string, string> } = {},
  ): Promise<GitResult> {
    // Every spawn goes through safeGit (operator trust): repository-local drivers, hooks, fsmonitor and helpers
    // planted by a worker are neutralised, the operator's own global config is kept. See src/git/safeGit.ts.
    const r = await safeGit(args, {
      cwd: this.repoRoot,
      trust: "operator",
      timeoutMs: opts.timeout ?? 120_000,
      maxBuffer: 64 * 1024 * 1024,
      ...(opts.env ? { env: opts.env } : {}),
      ...(this.signal ? { signal: this.signal } : {}),
    });
    return { stdout: opts.preserveStdout ? r.stdout : r.stdout.trim(), stderr: r.stderr.trim(), code: r.code };
  }

  /**
   * Whether `path` exists. Only ENOENT/ENOTDIR mean gone; any other error (EACCES, ESTALE, EIO...)
   * is unknown, so it throws rather than let a live worktree's administration be treated as vanished.
   */
  private async pathExists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw new Error(`cannot tell whether ${path} exists (${code ?? String(error)}); nothing was changed`);
    }
  }

  private readonly identityFallbacks = new Map<string, Promise<string[]>>();

  /**
   * `-c` options giving commits an identity ONLY for the key git lacks (CI runners, fresh containers);
   * a configured name or email is kept. Read in `cwd` (the worktree that commits).
   */
  private fallbackIdentityArgs(cwd: string = this.repoRoot): Promise<string[]> {
    let cached = this.identityFallbacks.get(cwd);
    if (!cached) {
      cached = (async () => {
        const configured = async (key: string): Promise<boolean> => {
          const r = await this.git(["-C", cwd, "config", "--get", key]);
          return r.code === 0 && r.stdout !== "";
        };
        return [
          ...((await configured("user.name")) ? [] : ["-c", "user.name=pi-engineering"]),
          ...((await configured("user.email")) ? [] : ["-c", "user.email=lanes@pi-engineering.local"]),
        ];
      })();
      this.identityFallbacks.set(cwd, cached);
    }
    return cached;
  }

  private requireQuery(result: GitResult, operation: string, args: readonly string[]): GitResult {
    if (result.code !== 0) throw new GitQueryError(operation, args, result.code, result.stderr || result.stdout);
    return result;
  }

  get root(): string {
    return this.repoRoot;
  }

  /** Canonical shared object/admin directory, equal across linked worktrees. */
  async commonDir(): Promise<string> {
    const r = await this.git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (r.code !== 0) throw new Error(`git common directory lookup failed: ${r.stderr}`);
    return resolveCommonDir(r.stdout, this.repoRoot);
  }

  private async candidateStateDir(create = true): Promise<string> {
    const dir = join(await this.commonDir(), "pi-engineering-candidates");
    if (create) await mkdir(dir, { recursive: true });
    return dir;
  }

  /**
   * Lock publication briefly hard-links its owner record. Keep that private
   * metadata out of Git's top-level file namespace, which safeGit scans for
   * hostile hard links. All linked worktrees still share this directory.
   * Drain old runtime processes before upgrading: they use the legacy names.
   */
  private async administrationLockFile(kind: "worktree" | "promotion"): Promise<string> {
    const dir = join(await this.commonDir(), "pi-engineering-locks");
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!(await lstat(dir)).isDirectory()) throw new Error("unsafe git administration lock directory");
    return join(dir, `pi-engineering-${kind}`);
  }

  private async assertLegacyLockAbsent(kind: "worktree" | "promotion"): Promise<void> {
    const path = join(await this.commonDir(), `pi-engineering-${kind}.lock`);
    try {
      await lstat(path);
      throw new Error(
        `legacy repository ${kind} critical section is held; drain old runtime processes before upgrading`,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async assertPromotionUnlocked(): Promise<void> {
    await this.assertLegacyLockAbsent("promotion");
    const lock = `${await this.administrationLockFile("promotion")}.lock`;
    try {
      await lstat(lock);
      throw new Error("repository promotion critical section is held");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /**
   * How worktree admin waits for another process's promotion critical section.
   * Promotion is short and lives in the shared checkout; a worker allocating a
   * worktree queues behind it instead of failing and burning an attempt.
   */
  promotionWait: { ceilingMs: number; pollMs: number; now: () => number; sleep: (ms: number) => Promise<void> } = {
    ceilingMs: 600_000,
    pollMs: 50,
    now: Date.now,
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };

  /**
   * Run worktree admin (add / branch create / reconcile / cleanup) under a short
   * per-repo cross-process file lock, first waiting out any promotion critical
   * section. Bounded by the promotion-wait ceiling and abortable through the
   * guard (lost authority throws out of the wait).
   */
  private async withWorktreeSection<T>(guard: GitMutationGuard | undefined, fn: () => Promise<T>): Promise<T> {
    const { ceilingMs, pollMs, now, sleep } = this.promotionWait;
    const deadline = now() + ceilingMs;
    const lockFile = await this.administrationLockFile("worktree");
    let backoff = pollMs;
    for (let polls = 0; ; polls++) {
      guard?.assertAuthoritative();
      let lock: ExclusiveFileLock | undefined;
      let failure: unknown;
      try {
        await this.assertLegacyLockAbsent("worktree");
        await this.assertPromotionUnlocked();
        lock = await ExclusiveFileLock.acquire(lockFile);
      } catch (error) {
        failure = error;
      }
      if (lock) {
        try {
          return await fn();
        } finally {
          lock.release();
        }
      }
      const unrelated = (failure as NodeJS.ErrnoException | undefined)?.code;
      if (now() >= deadline || polls >= Math.ceil(ceilingMs / pollMs) + 1 || (unrelated && unrelated !== "ENOENT")) {
        throw failure;
      }
      await sleep(Math.min(backoff, Math.max(1, deadline - now())));
      backoff = Math.min(backoff * 2, 1_000);
    }
  }

  /**
   * True when a durable record provably belongs to another (missionId, repoId).
   *
   * The state directory lives in the git common dir, which every linked
   * worktree shares, so a mission sees records written by missions bound to
   * other checkout roots (each root has its own repoId) and by other missions.
   * Such records are not the caller's to validate: parts of their canonical
   * identity (the candidate worktree path) derive from the root that wrote
   * them, so validating them from another root reports false corruption.
   *
   * Candidate records are attributed by a parseable, differing owner alone:
   * foreign candidates are never a reason to stop or quarantine. The other
   * journals pass `canonical` and additionally require the payload to hash to
   * its own filename. Unreadable records name no owner and stay subject to the
   * caller's validation.
   */
  private isForeignDurableRecord<T extends { missionId?: unknown; repoId?: unknown }>(
    parsed: T,
    missionId: string,
    repoId: string,
    canonical?: { file: string; name: (record: T) => string },
  ): boolean {
    if (typeof parsed !== "object" || parsed === null) return false;
    const owner = parsed as { missionId?: unknown; repoId?: unknown };
    if (typeof owner.missionId !== "string" || owner.missionId.trim().length === 0) return false;
    if (typeof owner.repoId !== "string" || owner.repoId.trim().length === 0) return false;
    if (owner.missionId === missionId && owner.repoId === repoId) return false;
    if (!canonical) return true;
    try {
      return canonical.file === canonical.name(parsed);
    } catch {
      return false;
    }
  }

  private durableIdentityName(prefix: string, parts: Array<string | number>): string {
    const digest = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    return `${prefix}.${digest}.json`;
  }

  /** True when a parsed payload names exactly this (missionId, repoId). */
  private namesOwner(parsed: unknown, missionId: string, repoId: string): boolean {
    if (typeof parsed !== "object" || parsed === null) return false;
    const owner = parsed as { missionId?: unknown; repoId?: unknown };
    return owner.missionId === missionId && owner.repoId === repoId;
  }

  /**
   * Moves a failing record aside; the sidecar is written only after a successful
   * rename. "gone" means a concurrent loader already moved or removed it.
   */
  private async quarantineRecord(dir: string, name: string, reason: string): Promise<string | "gone" | undefined> {
    try {
      const qdir = join(dir, "quarantine");
      await mkdir(qdir, { recursive: true });
      await rename(join(dir, name), join(qdir, name));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : undefined;
    }
    await writeFile(join(dir, "quarantine", `${name}.reason.txt`), `${reason}\n`, "utf8").catch(() => {});
    return `quarantine/${name}`;
  }

  /** Records a diagnostic, quarantining the file only when it provably belongs to this mission. */
  private async reportRecord(
    dir: string,
    diagnostics: DurableRecordDiagnostic[],
    name: string,
    reason: string,
    owned: boolean,
    opts: { blocking?: boolean; note?: string } = {},
  ): Promise<void> {
    const entry: DurableRecordDiagnostic = { file: name, reason };
    if (opts.blocking !== undefined) entry.blocking = opts.blocking;
    if (owned) {
      const moved = await this.quarantineRecord(dir, name, opts.note ? `${reason}\n${opts.note}` : reason);
      if (moved === "gone") return;
      if (moved) entry.quarantinedTo = moved;
    }
    diagnostics.push(entry);
  }

  /** Reads a record for the unreadable path; null when it vanished concurrently. */
  private async rawRecord(dir: string, name: string): Promise<string | null> {
    try {
      return await readFile(join(dir, name), "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "";
    }
  }

  /** True when the basename has the `pi-eng-<base36>-<branch>` worktree shape. */
  private hasWorktreeShape(path: string, branch: string): boolean {
    const escaped = branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^pi-eng-[0-9a-z]+-${escaped}$`).test(basename(path));
  }

  worktreePath(branch: string): string {
    return join(this.repoRoot, "..", `${this.worktreeNamespacePrefix()}${branch}`);
  }

  /**
   * Basename prefix shared by every worktree this repository's runtime creates
   * (`pi-eng-<hash(repoRoot)>-`). Siblings of the repo root carrying it belong
   * to this runtime and nothing else; the janitor reclaims only inside it.
   */
  worktreeNamespacePrefix(): string {
    return `pi-eng-${shortHash(this.repoRoot)}-`;
  }

  /** Every linked worktree git knows about, primary checkout excluded. */
  async listLinkedWorktrees(): Promise<Array<{ path: string; branch: string | null; head: string | null }>> {
    // Only the janitor sweep lists this way; the tag lets observers (tests) tell it from other git use.
    const listed = await this.git(["worktree", "list", "--porcelain"], {
      preserveStdout: true,
      env: { PI_HOUSEKEEPING_SWEEP: "1" },
    });
    if (listed.code !== 0) throw new Error(`git worktree list failed: ${listed.stderr}`);
    const out: Array<{ path: string; branch: string | null; head: string | null }> = [];
    for (const entry of listed.stdout.split(/\n\n+/)) {
      const lines = entry.split("\n");
      const path = lines
        .find((l) => l.startsWith("worktree "))
        ?.slice("worktree ".length)
        .trim();
      if (!path || path === this.repoRoot) continue;
      const branch =
        lines
          .find((l) => l.startsWith("branch "))
          ?.slice("branch ".length)
          .trim() ?? null;
      const head =
        lines
          .find((l) => l.startsWith("HEAD "))
          ?.slice("HEAD ".length)
          .trim() ?? null;
      out.push({ path, branch: branch ? branch.replace(/^refs\/heads\//, "") : null, head });
    }
    return out;
  }

  private branchCleanupStateName(
    record: Pick<PendingBranchCleanup, "missionId" | "repoId" | "path" | "branch">,
  ): string {
    return this.durableIdentityName("cleanup", [record.missionId, record.repoId, record.path, record.branch]);
  }

  private async persistPendingBranchCleanup(record: PendingBranchCleanup, guard?: GitMutationGuard): Promise<void> {
    guard?.assertAuthoritative();
    const dir = await this.candidateStateDir();
    const target = join(dir, this.branchCleanupStateName(record));
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(record), "utf8");
    guard?.assertAuthoritative();
    await rename(temporary, target);
  }

  async loadPendingBranchCleanupInventory(missionId: string, repoId: string): Promise<PendingBranchCleanupInventory> {
    const dir = await this.candidateStateDir(false);
    const records: PendingBranchCleanup[] = [];
    const diagnostics: DurableRecordDiagnostic[] = [];
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (!name.startsWith("cleanup.") || !name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(await readFile(join(dir, name), "utf8")) as PendingBranchCleanup;
        if (
          this.isForeignDurableRecord(parsed, missionId, repoId, {
            file: name,
            name: (r) => this.branchCleanupStateName(r),
          })
        ) {
          continue;
        }
        const structurallyValid =
          typeof parsed.missionId === "string" &&
          parsed.missionId.trim().length > 0 &&
          typeof parsed.repoId === "string" &&
          parsed.repoId.trim().length > 0 &&
          typeof parsed.path === "string" &&
          parsed.path.trim().length > 0 &&
          typeof parsed.branch === "string" &&
          parsed.branch.trim().length > 0 &&
          ["intent", "worktree_removed", "branch_deleted"].includes(parsed.state);
        if (!structurallyValid || name !== this.branchCleanupStateName(parsed)) {
          await this.reportRecord(
            dir,
            diagnostics,
            name,
            "cleanup journal has invalid identity or phase",
            this.namesOwner(parsed, missionId, repoId),
          );
        } else if (parsed.missionId === missionId && parsed.repoId === repoId) {
          records.push(parsed);
        }
      } catch (error) {
        const raw = await this.rawRecord(dir, name);
        if (raw === null) continue;
        await this.reportRecord(
          dir,
          diagnostics,
          name,
          `cleanup journal is unreadable: ${error instanceof Error ? error.message : String(error)}`,
          raw.includes(JSON.stringify(missionId)),
        );
      }
    }
    return { records, diagnostics };
  }

  /** Most recent commit reachable from HEAD that touched `paths`, or null when none did. */
  async lastCommitTouching(paths: string[]): Promise<string | null> {
    const args = ["log", "-1", "--format=%H", "--", ...paths];
    const r = this.requireQuery(await this.git(args), "last commit touching paths query", args);
    return r.stdout || null;
  }

  /**
   * Newest commit reachable from HEAD but not from `commit` that touches `paths`,
   * or null when none does. Reachability (not commit date) decides, so a scope
   * commit on a merged side branch is never masked by an older ancestor.
   */
  async lastCommitTouchingSince(commit: string, paths: string[]): Promise<string | null> {
    const args = ["log", "-1", "--format=%H", `${commit}..HEAD`, "--", ...paths];
    const r = this.requireQuery(await this.git(args), "scope commits since query", args);
    return r.stdout || null;
  }

  async headCommit(): Promise<string> {
    const r = await this.git(["rev-parse", "HEAD"]);
    if (r.code !== 0) throw new Error(`git rev-parse HEAD failed: ${r.stderr}`);
    return r.stdout;
  }

  /** Resolve a ref only when this repository owns the referenced commit. */
  async resolveCommit(ref: string): Promise<string | null> {
    const args = ["rev-parse", "--verify", `${ref}^{commit}`];
    const r = await this.git(args);
    if (r.code === 0 && r.stdout) return r.stdout;
    if (
      /needed a single revision|unknown revision|ambiguous argument|not a valid object name|bad revision/i.test(
        r.stderr,
      )
    ) {
      return null;
    }
    throw new GitQueryError("commit resolution query", args, r.code, r.stderr || r.stdout);
  }

  /** Resolve HEAD commit inside a specific worktree path. */
  async headCommitIn(path: string): Promise<string> {
    const r = await this.git(["-C", path, "rev-parse", "HEAD"]);
    if (r.code !== 0) throw new Error(`git rev-parse HEAD in ${path} failed: ${r.stderr}`);
    return r.stdout;
  }

  async currentBranch(): Promise<string | null> {
    const args = ["branch", "--show-current"];
    const r = this.requireQuery(await this.git(args), "current branch query", args);
    return r.stdout || null;
  }

  /** Noncritical panel-only best effort; safety decisions use the checked query methods below. */
  async status(): Promise<string> {
    const r = await this.git(["status", "--short"]);
    return r.stdout;
  }

  /** Working-tree status inside a specific path (e.g. a candidate worktree). */
  async statusIn(path: string): Promise<string> {
    const args = ["-C", path, "status", "--short"];
    const r = this.requireQuery(await this.git(args), `status query in ${path}`, args);
    return r.stdout;
  }

  /**
   * Create an isolated worktree on a new branch at the given base commit.
   * (INV-004 candidate isolation.)
   *
   * The worktree path is derived from the repo root so that multiple repos (or
   * parallel test fixtures) never collide. A stale leftover at the path is
   * replaced only when it is a registered, clean worktree (plain
   * `git worktree remove`, never `--force`); a dirty or unregistered leftover
   * makes creation fail with an operator-facing error. A leftover branch is
   * deleted only when its tip is contained in another local branch or tag
   * (compare-and-swap), else renamed to `superseded/<branch>-<ts>` so its
   * commits stay reachable.
   */
  async createWorktree(baseCommit: string, branch: string, guard?: GitMutationGuard): Promise<WorktreeInfo> {
    return this.serialize(() =>
      this.withWorktreeSection(guard, async () => {
        // Place the worktree as a SIBLING of the repo root (outside the working
        // tree). Deriving the path from `this.cwd` would, when the runtime is
        // opened from a subdirectory, drop the worktree INSIDE the repo (visible
        // as an untracked dir in the main tree). repoRoot is stable regardless of
        // where the runtime was opened.
        const parent = join(this.repoRoot, "..");
        const path = join(parent, `pi-eng-${shortHash(this.repoRoot)}-${branch}`);
        // Defense in depth: never let stale-cleanup remove the primary checkout or
        // a path outside this repo's worktree namespace (see assertSafeWorktreePath).
        this.assertSafeWorktreePath(path);
        await mkdir(parent, { recursive: true }).catch(() => {});
        // Crash recovery, fail closed: a leftover at the path or branch is only
        // replaced when it provably holds nothing; otherwise the data is kept.
        guard?.assertAuthoritative();
        await this.clearStaleWorktreeTarget(path, branch, guard);
        guard?.assertAuthoritative();
        const add = await this.git(["worktree", "add", path, "-b", branch, baseCommit]);
        if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr}`);
        try {
          await this.stampWorktreeOwner(path, branch);
        } catch (error) {
          // Never leave an unmarked pi-engineering worktree behind: it is brand new, so remove it
          // with a plain remove (and drop its still-empty branch) and fail.
          await this.git(["worktree", "remove", path]).catch(() => {});
          await this.git(["update-ref", "-d", `refs/heads/${branch}`, baseCommit]).catch(() => {});
          throw new Error(
            `cannot write the ownership marker for ${path}: ${error instanceof Error ? error.message : error}`,
          );
        }
        await this.linkSharedNodeModules(path);
        return { path, branch };
      }),
    );
  }

  /** Write the `pi-eng-owner.json` ownership marker (see ownerMarker.ts). */
  private async stampWorktreeOwner(path: string, branch: string | null): Promise<void> {
    await writeOwnerMarker(path, { repoRoot: this.repoRoot, repoRootHash: shortHash(this.repoRoot), branch });
  }

  /** True when `<worktree>/node_modules` is the symlink `linkSharedNodeModules` created for this repo. */
  private async isOwnNodeModulesLink(worktreePath: string): Promise<boolean> {
    const target = join(worktreePath, "node_modules");
    try {
      if (!(await lstat(target)).isSymbolicLink()) return false;
      return (await realpath(target)) === (await realpath(join(this.repoRoot, "node_modules")));
    } catch {
      return false;
    }
  }

  /**
   * Remove a worktree with a plain `git worktree remove`, after checking that
   * nothing user-owned would be lost. git refuses modified/untracked files but
   * silently deletes IGNORED ones (`.env`, ...), so ignored files other than the
   * derived root dirs (node_modules, target, .next, dist, coverage) also block.
   * Our own `node_modules` link is unlinked only after every check passed.
   * Returns a refusal reason, or null once the worktree is gone.
   */
  private async removeWorktreeChecked(path: string, guard?: GitMutationGuard): Promise<string | null> {
    const refusal = await this.refusalFor(path);
    if (refusal !== null) {
      await this.recordKeptWorktree(path, refusal);
      return refusal;
    }
    guard?.assertAuthoritative();
    // Authoritative admin dir (a live worktree names it itself); without one we cannot save a detached
    // HEAD or see an in-progress rebase, so the worktree stays.
    const admin = await this.adminDirFor(path);
    const unsafe = admin === null ? await this.unidentifiedAdminReason(path) : await this.inProgressReason(admin, path);
    if (unsafe !== null) {
      await this.recordKeptWorktree(path, unsafe);
      return unsafe;
    }
    await this.preserveDetachedHead(admin as string, basename(path));
    const ownLink = await this.isOwnNodeModulesLink(path);
    if (ownLink) await unlink(join(path, "node_modules")).catch(() => {});
    // Re-check immediately before the remove: shrinks the window in which a worker could write.
    const again = await this.refusalFor(path);
    if (again === null) {
      const removed = await this.git(["worktree", "remove", path]);
      if (removed.code === 0) return null;
      await this.relinkNodeModules(ownLink, path);
      const reason = removed.stderr || removed.stdout || "git worktree remove failed";
      await this.recordKeptWorktree(path, reason);
      return reason;
    }
    await this.relinkNodeModules(ownLink, path);
    await this.recordKeptWorktree(path, again);
    return again;
  }

  /** `; a rebase/merge may be in progress in <path> (...)` when the worktree's admin dir shows one, else "". */
  private async inProgressHint(path: string): Promise<string> {
    const admin = await this.adminDirFor(path).catch(() => null);
    const busy = admin === null ? null : await this.inProgressReason(admin, path);
    return busy === null ? "" : `; a rebase/merge may be in progress in ${path}: ${busy}`;
  }

  private async unidentifiedAdminReason(path: string): Promise<string> {
    const matches = await this.adminMatches(path);
    return matches.length > 1
      ? `several administrative directories claim ${path} (${matches.join(", ")}); remove the stale one(s) yourself`
      : `the administrative directory of ${path} cannot be identified; inspect it yourself`;
  }

  private async refusalFor(path: string): Promise<string | null> {
    const ownLink = await this.isOwnNodeModulesLink(path);
    const blockers = await removalBlockers(path, { ownNodeModulesLink: ownLink });
    if (blockers === null) return "the worktree cannot be inspected";
    if (blockers.length > 0) {
      return `it holds files removal would lose (${blockers.length}): ${blockers.slice(0, 5).join(", ")}${await this.inProgressHint(path)}`;
    }
    return null;
  }

  private async relinkNodeModules(wasLinked: boolean, path: string): Promise<void> {
    if (!wasLinked) return;
    await this.linkSharedNodeModules(path);
    if (!(await this.isOwnNodeModulesLink(path))) {
      emitTelemetry({ level: "warning", text: `could not restore the node_modules link in kept worktree ${path}` });
    }
  }

  /**
   * Durable list of worktrees that cleanup refused to remove (`kept-scratch-worktrees.jsonl` in the
   * candidate state dir): nobody else reclaims them, so a later janitor can adopt this list. Also the
   * place where the ownership marker is read (for the record only, never as a gate).
   */
  private async recordKeptWorktree(path: string, reason: string): Promise<void> {
    try {
      let marker: unknown = null;
      try {
        const gitdir = (await this.git(["-C", path, "rev-parse", "--absolute-git-dir"])).stdout;
        const read = readOwnerMarker(gitdir, { repoRoot: this.repoRoot });
        marker = read.ok ? read.marker : { invalid: read.reason };
      } catch {
        marker = { invalid: "unreadable" };
      }
      const file = join(await this.candidateStateDir(), "kept-scratch-worktrees.jsonl");
      const record = { path, reason, ts: new Date().toISOString(), marker };
      // Bounded: one line per path (a repeat updates it, an identical repeat is skipped) and a hard cap.
      const lines = (await readFile(file, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .filter((line) => {
          try {
            const p = (JSON.parse(line) as { path?: string }).path;
            return p === path || (typeof p === "string" && existsSync(p)); // drop entries whose worktree is gone
          } catch {
            return false;
          }
        });
      const index = lines.findIndex((line) => {
        try {
          return (JSON.parse(line) as { path?: string }).path === path;
        } catch {
          return false;
        }
      });
      if (index >= 0) {
        if ((JSON.parse(lines[index] as string) as { reason?: string }).reason === reason) return;
        lines[index] = JSON.stringify(record);
      } else if (lines.length >= MAX_KEPT_RECORDS) {
        emitTelemetry({
          level: "warning",
          text: `kept-worktrees list is full (${MAX_KEPT_RECORDS}); not recording ${path}`,
        });
        return;
      } else {
        lines.push(JSON.stringify(record));
      }
      const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(tmp, `${lines.join("\n")}\n`, "utf8");
      await rename(tmp, file);
      emitTelemetry({ level: "warning", text: `worktree kept (not removed): ${path}: ${reason}` });
    } catch {
      // Reporting must never turn a refusal into a failure of the caller.
    }
  }

  private async registeredWorktrees(): Promise<Array<{ path: string; branch: string | null }>> {
    const listed = await this.git(["worktree", "list", "--porcelain"], { preserveStdout: true });
    if (listed.code !== 0) throw new Error(`cannot list worktrees: ${listed.stderr}`);
    const out: Array<{ path: string; branch: string | null }> = [];
    for (const block of listed.stdout.split(/\n\n+/)) {
      const lines = block.split("\n");
      const wt = lines.find((l) => l.startsWith("worktree "));
      if (!wt) continue;
      const br = lines.find((l) => l.startsWith("branch refs/heads/"));
      out.push({ path: wt.slice("worktree ".length), branch: br ? br.slice("branch refs/heads/".length) : null });
    }
    return out;
  }

  /** Refuse (loudly: thrown and reported as a warning) instead of replacing something we cannot prove disposable. */
  private refuseReplace(message: string): never {
    emitTelemetry({ level: "warning", text: `worktree creation refused, existing data kept: ${message}` });
    throw new Error(message);
  }

  /**
   * Make `path` and `branch` free for `worktree add` without destroying data.
   * Never uses `--force`, `rm -rf` or `branch -D`.
   */
  private async clearStaleWorktreeTarget(path: string, branch: string, guard?: GitMutationGuard): Promise<void> {
    const present = await this.pathExists(path);
    const real = present ? await realpath(path).catch(() => path) : path;
    const registered = (await this.registeredWorktrees()).find((w) => w.path === path || w.path === real);
    if (registered) {
      if (present) {
        const refusal = await this.removeWorktreeChecked(path, guard);
        if (refusal !== null) {
          this.refuseReplace(
            `refusing to replace the existing worktree at ${path} (kept; inspect it and remove it yourself): ${refusal}`,
          );
        }
      } else {
        const claims = await this.adminMatches(path);
        if (claims.length !== 1) {
          this.refuseReplace(
            `refusing to replace the registered worktree at ${path}: ${
              claims.length > 1
                ? `several administrative directories claim it (${claims.join(", ")}); remove the stale one(s) yourself`
                : "its administrative directory cannot be found; run `git worktree prune` after checking it"
            }`,
          );
        }
        const kept = await this.forgetWorktreeAdmin(path); // metadata only: the working directory is already gone
        if (kept !== null) {
          this.refuseReplace(`refusing to replace the registered worktree at ${path} (admin data kept): ${kept}`);
        }
      }
    } else if (present) {
      const entries = await readdir(path).catch(() => null);
      if (entries === null || entries.length > 0) {
        this.refuseReplace(
          `refusing to replace ${path}: it exists but is not a registered worktree of this repository; move or remove it yourself`,
        );
      }
      await rmdir(path);
    }
    const holder = (await this.registeredWorktrees()).find((w) => w.branch === branch);
    if (holder) throw new Error(`branch ${branch} is checked out at ${holder.path}; refusing to reuse it`);
    await this.deleteOrPreserveBranchLocked(branch, guard);
  }

  /** Path of the worktree (primary included) that has `branch` checked out, or null. */
  private async checkedOutAt(branch: string): Promise<string | null> {
    const listed = (await this.registeredWorktrees()).find((w) => w.branch === branch)?.path;
    if (listed) return listed;
    // A worktree mid-rebase/bisect has a DETACHED HEAD but still owns the branch it will move.
    const common = await this.commonGitDir();
    if (common === null) return null;
    const dirs = [common];
    for (const name of await readdir(join(common, "worktrees")).catch(() => [] as string[])) {
      dirs.push(join(common, "worktrees", name));
    }
    for (const dir of dirs) {
      for (const file of ["rebase-merge/head-name", "rebase-apply/head-name", "BISECT_START"]) {
        const value = (await readFile(join(dir, file), "utf8").catch(() => "")).trim();
        if (value === `refs/heads/${branch}` || value === branch) return `${dir} (rebase/bisect in progress)`;
      }
      // `rebase --update-refs` will move every branch listed here.
      const updates = await readFile(join(dir, "rebase-merge/update-refs"), "utf8").catch(() => "");
      for (const line of updates.split("\n")) {
        const ref = line.trim().split(/\s+/)[0];
        if (ref === `refs/heads/${branch}`) return `${dir} (rebase --update-refs in progress)`;
      }
    }
    return null;
  }

  /** The tip of `refs/heads/<branch>`, or null. */
  private async branchTip(branch: string): Promise<string | null> {
    const tip = await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
    return tip.code === 0 && tip.stdout ? tip.stdout : null;
  }

  /**
   * Delete `branch` only when provably contained elsewhere, never `-D`:
   * its tip is reachable from ANOTHER local branch or a tag (compare-and-swap `update-ref -d`).
   * Not `git branch -d` (it also trusts the upstream), not remote-tracking refs (`fetch --prune` /
   * lease pushes can drop them), not a detached HEAD (it moves). HEAD's own branch is in refs/heads.
   * Returns null when it was not deleted.
   */
  private async deleteIfContained(branch: string): Promise<GitResult | null> {
    const tip = await this.branchTip(branch);
    if (tip === null) return null;
    if ((await this.checkedOutAt(branch)) !== null) return null;
    const others = await this.git([
      "for-each-ref",
      "--contains",
      tip,
      "--format=%(refname) %(symref)",
      "refs/heads",
      "refs/tags",
    ]);
    // A symbolic alias under refs/heads that points AT this branch is not an independent copy.
    const elsewhere = others.stdout
      .split("\n")
      .filter((line) => line && !line.endsWith(` refs/heads/${branch}`))
      .map((line) => line.split(" ")[0] as string)
      .filter((ref) => ref !== `refs/heads/${branch}`);
    if (others.code !== 0 || elsewhere.length === 0) return null;
    const cas = await this.git(["update-ref", "-d", `refs/heads/${branch}`, tip]);
    return cas.code === 0 ? cas : null;
  }

  /**
   * Delete `branch` when contained elsewhere (see `deleteIfContained`), otherwise rename it to
   * `superseded/<branch>-<ts>` so its commits stay reachable. Never `-D`. `renamedTo` is set
   * when the branch was preserved. Returns null when the branch does not exist.
   */
  async deleteOrPreserveBranch(
    branch: string,
    guard?: GitMutationGuard,
  ): Promise<(GitResult & { renamedTo?: string; kept?: string }) | null> {
    // Repo-wide worktree lock: two instances deleting branches at the same unique tip must not
    // each see the other as "elsewhere".
    return this.serialize(() =>
      this.withWorktreeSection(guard, () => this.deleteOrPreserveBranchLocked(branch, guard)),
    );
  }

  /**
   * For a throwaway review branch: when every non-merge commit on it is already contained in
   * another local branch/tag, only reproducible test merges are unique to it, so it is deleted
   * (compare-and-swap); otherwise it goes through `deleteOrPreserveBranch` (renamed, never lost).
   */
  async deleteScratchBranch(
    branch: string,
    guard?: GitMutationGuard,
  ): Promise<(GitResult & { renamedTo?: string; kept?: string }) | null> {
    return this.serialize(() =>
      this.withWorktreeSection(guard, async () => {
        const tip = await this.branchTip(branch);
        if (tip === null) return null;
        if ((await this.checkedOutAt(branch)) === null && (await this.onlyReproducibleHere(branch, tip))) {
          const cas = await this.git(["update-ref", "-d", `refs/heads/${branch}`, tip]);
          if (cas.code === 0) return cas;
        }
        return this.deleteOrPreserveBranchLocked(branch, guard);
      }),
    );
  }

  /**
   * True when everything unique to `branch` can be rebuilt: every non-merge commit is contained in
   * another local branch/tag, and every unique merge commit's tree equals a fresh merge of its own
   * two parents (so it carries no hand-made resolution or amended content).
   */
  private async onlyReproducibleHere(branch: string, tip: string): Promise<boolean> {
    const notElsewhere = ["--not", `--exclude=${branch}`, "--branches", "--tags"]; // exclude is relative to refs/heads/
    const unique = await this.git(["rev-list", "--no-merges", tip, ...notElsewhere]);
    if (unique.code !== 0 || unique.stdout !== "") return false;
    const merges = await this.git(["rev-list", "--merges", "--parents", tip, ...notElsewhere]);
    if (merges.code !== 0) return false;
    const mergeLines = merges.stdout.split("\n").filter(Boolean);
    if (mergeLines.length > 50) return false; // too many to re-merge cheaply: preserve instead
    for (const line of mergeLines) {
      const [commit, ...parents] = line.split(" ");
      if (parents.length !== 2) return false;
      const fresh = await this.git(["merge-tree", "--write-tree", parents[0] as string, parents[1] as string]);
      const actual = await this.git(["rev-parse", `${commit}^{tree}`]);
      if (fresh.code !== 0 || fresh.stdout.split("\n")[0] !== actual.stdout) return false;
    }
    return true;
  }

  private async deleteOrPreserveBranchLocked(
    branch: string,
    guard?: GitMutationGuard,
  ): Promise<(GitResult & { renamedTo?: string; kept?: string }) | null> {
    if ((await this.branchTip(branch)) === null) return null;
    guard?.assertAuthoritative();
    const holder = await this.checkedOutAt(branch);
    if (holder !== null) {
      // Neither deleting nor renaming a branch another worktree has checked out is safe: keep it as is.
      emitTelemetry({ level: "warning", text: `branch ${branch} kept: it is checked out at ${holder}` });
      return { stdout: "", stderr: `branch ${branch} is checked out at ${holder}; kept`, code: 0, kept: holder };
    }
    const deleted = await this.deleteIfContained(branch);
    if (deleted) return deleted;
    const stamp = compactStamp();
    for (let n = 0; ; n++) {
      const target = `superseded/${branch}-${stamp}${n === 0 ? "" : `.${n}`}`;
      if ((await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${target}`])).code === 0) continue;
      const renamed = await this.git(["branch", "-m", branch, target]);
      if (renamed.code !== 0) {
        throw new Error(`cannot preserve branch ${branch}: ${renamed.stderr || renamed.stdout}`);
      }
      return { ...renamed, renamedTo: target };
    }
  }

  /**
   * Link the repo root's `node_modules` into a freshly created worktree.
   *
   * Worktrees are created as SIBLINGS of the repo root, so the verifier's
   * walk-up from the worktree cwd never reaches the repo root's
   * `node_modules` and bare binaries (`tsc`, `biome`, `tsx`, ...) are not
   * found — every deterministic check (the integration verifier, recovery)
   * fails with "tsc: not found". Symlinking the shared `node_modules`
   * (rather than reinstalling) is the documented convention (AGENTS.md) and
   * keeps the dependency cache singular. No-op when the repo declares no
   * `node_modules` or the worktree already has one. Best-effort: a link
   * failure never breaks worktree creation (git operations don't need it).
   */
  private async linkSharedNodeModules(worktreePath: string): Promise<void> {
    const source = join(this.repoRoot, "node_modules");
    try {
      await access(source);
    } catch {
      return; // no node_modules at the repo root; nothing to share
    }
    const target = join(worktreePath, "node_modules");
    try {
      await lstat(target);
      return; // already present (a real dir from a prior provisioning)
    } catch {
      // absent: create the symlink below
    }
    let linkTarget = source;
    try {
      // Point at the real directory so a symlinked repo node_modules does not
      // produce a chain of symlinks in the worktree.
      linkTarget = await realpath(source);
    } catch {
      // keep the plain path if realpath fails
    }
    try {
      await symlink(linkTarget, target);
    } catch (err) {
      void err; // best-effort provisioning; never break worktree creation
    }
  }

  /**
   * Refuse to remove a path that is not one of this repo's own linked
   * worktrees. Worktrees are SIBLINGS of the repo root named
   * `pi-eng-<shortHash(repoRoot)>-<branch>`; the primary checkout and any
   * path outside that namespace must never be removed by worktree cleanup.
   * Throws so a path-derivation error can never make the orchestrator delete
   * its own (or another's) primary checkout or `.git`.
   */
  private isOwnWorktreePath(path: string): boolean {
    const root = resolve(this.repoRoot);
    const target = resolve(path);
    const prefix = `${join(dirname(root), `pi-eng-${shortHash(root)}`)}-`;
    return target !== root && target.startsWith(prefix) && target !== prefix;
  }

  assertSafeWorktreePath(path: string): void {
    const root = resolve(this.repoRoot);
    const target = resolve(path);
    if (target === root) {
      throw new Error(`refusing to remove the primary checkout: ${target}`);
    }
    const prefix = `${join(dirname(root), `pi-eng-${shortHash(root)}`)}-`;
    if (!target.startsWith(prefix) || target === prefix) {
      throw new Error(`refusing to remove a path outside the worktree namespace: ${target}`);
    }
  }

  /**
   * Drop the administrative directory for ONE worktree path, if it is stale.
   *
   * This replaces `git worktree prune`, which is global: it removes the
   * administrative directory of every worktree whose working directory is
   * currently missing, including ones created moments ago — the
   * `gc.worktreePruneExpire` default does not protect them (checked against the
   * installed git). Since candidate isolation creates worktrees in parallel,
   * and `git worktree add` has a window where the administrative directory
   * exists before the working directory does, a prune issued by one creation
   * could delete a sibling's and leave it unusable
   * ("fatal: not a git repository: .../worktrees/<name>").
   *
   * Locking around the prune fixed that and cost the parallelism it was
   * protecting — candidates stopped overlapping at all. Removing only this
   * path's entry needs no lock, because every caller owns a distinct path.
   */
  private async forgetWorktreeAdmin(path: string): Promise<string | null> {
    // Metadata only: while the directory exists it may be a copy or another spelling of a LIVE worktree.
    if (await this.pathExists(path)) {
      return `${path} still exists; only the administration of a vanished worktree is forgotten`;
    }
    const admin = await this.adminDirFor(path);
    if (admin === null) return null;
    const busy = await this.inProgressReason(admin, path);
    if (busy !== null) return busy;
    const lock = await readFile(join(admin, "locked"), "utf8").then(
      (text) => text.trim(),
      () => null,
    );
    if (lock !== null) {
      emitTelemetry({ level: "warning", text: `worktree admin ${admin} is locked; left untouched` });
      return `the worktree is locked (${lock || "no reason given"}); run \`git worktree unlock ${path}\` if that is intended`;
    }
    // Save detached-HEAD commits that no branch/tag holds BEFORE the admin dir (and its HEAD) goes.
    await this.preserveDetachedHead(admin, basename(path));
    await rm(admin, { recursive: true, force: true }).catch(() => {});
    return null;
  }

  /** Why this admin dir must not be dropped (an operation holds state in it), naming the command that ends it. */
  private async inProgressReason(adminDir: string, path: string): Promise<string | null> {
    const fixes: Array<[string, string]> = [
      ["rebase-merge", "rebase --abort"],
      ["rebase-apply", "rebase --abort"],
      ["MERGE_HEAD", "merge --abort"],
      ["MERGE_AUTOSTASH", "merge --abort"],
      ["CHERRY_PICK_HEAD", "cherry-pick --abort (or --quit)"],
      ["REVERT_HEAD", "revert --abort (or --quit)"],
      ["sequencer", "cherry-pick --quit (or revert --quit)"],
      ["BISECT_LOG", "bisect reset"],
    ];
    for (const [entry, command] of fixes) {
      if (
        await lstat(join(adminDir, entry)).then(
          () => true,
          () => false,
        )
      ) {
        return `an operation is in progress in ${path} (${entry}); finish it or run \`git -C ${shellQuote(path)} ${command}\``;
      }
    }
    return null;
  }

  /** The admin dir of the worktree at `path`: asked of git when the directory exists, else matched by pointer. */
  private async adminDirFor(path: string): Promise<string | null> {
    const common = await this.commonGitDir();
    if (common === null) return null;
    const present = await this.pathExists(path);
    if (present) {
      const own = await this.git(["-C", path, "rev-parse", "--absolute-git-dir"]);
      if (own.code === 0 && own.stdout) {
        const abs = await realpath(own.stdout).catch(() => own.stdout);
        const root = await realpath(join(common, "worktrees")).catch(() => join(common, "worktrees"));
        if (dirname(abs) === root) {
          const admin = join(common, "worktrees", basename(abs));
          // Git answers for a COPY or another spelling of a live worktree too: accept only the admin dir
          // that points back at exactly this directory.
          const real = await realpath(path).catch(() => path);
          const raw = (await readFile(join(admin, "gitdir"), "utf8").catch(() => "")).trim();
          const pointer = raw && !isAbsolute(raw) ? resolve(admin, raw) : raw;
          const pointed = pointer ? await realpath(pointer).catch(() => pointer) : "";
          if (pointed !== join(real, ".git")) return null;
          // A symlink onto a registered worktree is that worktree under another name.
          const leafLink = (await lstat(path)).isSymbolicLink();
          if (real !== path && leafLink && (await this.registeredWorktrees()).some((w) => w.path === real)) return null;
          return admin;
        }
      }
    }
    return this.findAdminDir(path);
  }

  private async commonGitDir(): Promise<string | null> {
    const common = await this.git(["rev-parse", "--git-common-dir"]);
    if (common.code !== 0 || !common.stdout) return null;
    return common.stdout.startsWith("/") ? common.stdout : join(this.repoRoot, common.stdout);
  }

  /**
   * The administrative directory of the worktree at `path`, found by the `gitdir` pointer each admin
   * dir records (never by guessing from the leaf name: git suffixes the name when the leaf is taken).
   * Null (and a telemetry note) when there is no single unambiguous match.
   */
  private async findAdminDir(path: string): Promise<string | null> {
    const matches = await this.adminMatches(path);
    if (matches.length > 1) {
      emitTelemetry({
        level: "warning",
        text: `ambiguous worktree admin dirs for ${path}; left untouched: ${matches.join(", ")}`,
      });
    }
    return matches.length === 1 ? (matches[0] as string) : null;
  }

  /** Every admin dir whose `gitdir` pointer names `path`. */
  async adminMatches(path: string): Promise<string[]> {
    const common = await this.commonGitDir();
    if (common === null) return [];
    const root = join(common, "worktrees");
    const names = await readdir(root).catch(() => [] as string[]);
    const wanted = new Set([join(path, ".git"), join(await realpath(path).catch(() => path), ".git")]);
    const matches: string[] = [];
    for (const name of names) {
      const raw = (await readFile(join(root, name, "gitdir"), "utf8").catch(() => "")).trim();
      // git >= 2.48 (`worktree.useRelativePaths`) may record the pointer relative to the admin dir.
      const pointer = raw && !isAbsolute(raw) ? resolve(join(root, name), raw) : raw;
      if (pointer && wanted.has(pointer)) matches.push(join(root, name));
    }
    return matches;
  }

  /**
   * A DETACHED worktree HEAD whose commit no local branch/tag contains would be orphaned when the
   * worktree or its admin dir goes: keep it as `superseded/detached-<leaf>-<ts>` first.
   */
  private async preserveDetachedHead(adminDir: string, leaf: string): Promise<void> {
    const head = (await readFile(join(adminDir, "HEAD"), "utf8").catch(() => "")).trim();
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) return; // symbolic ref or unreadable
    if ((await this.git(["cat-file", "-e", `${head}^{commit}`])).code !== 0) return;
    const held = await this.git(["for-each-ref", "--contains", head, "--format=%(refname)", "refs/heads", "refs/tags"]);
    if (held.code === 0 && held.stdout !== "") return;
    const clean =
      leaf
        .replace(/[^A-Za-z0-9._-]/g, "_")
        .replace(/\.{2,}/g, ".")
        .replace(/^[.-]+|[.-]+$/g, "")
        .slice(0, 60) || "wt";
    const base = `superseded/detached-${clean}-${shortHash(leaf)}-${compactStamp()}`;
    for (let n = 0; ; n++) {
      const name = n === 0 ? base : `${base}.${n}`;
      if ((await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])).code === 0) continue;
      const made = await this.git(["branch", name, head]);
      if (made.code !== 0 && (await this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])).code === 0) {
        continue; // a concurrent creator took this name between the check and the branch
      }
      if (made.code !== 0) throw new Error(`cannot preserve detached HEAD ${head} of ${leaf}: ${made.stderr}`);
      emitTelemetry({ level: "warning", text: `detached worktree HEAD ${head} kept as ${name}` });
      return;
    }
  }

  /**
   * Worktree paths that any durable record (candidate lifecycle, cleanup
   * intent, promotion, run) still names, across all missions. Matches on raw
   * text so an unreadable or foreign record still protects its worktree.
   * Quarantined records are scanned too.
   */
  async durablyReferencedWorktreePaths(candidates: readonly string[]): Promise<Set<string>> {
    const base = await this.candidateStateDir(false);
    const referenced = new Set<string>();
    // Quarantined records are evidence of a worktree somebody still has to recover.
    for (const dir of [base, join(base, "quarantine")]) {
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (!name.endsWith(".json")) continue;
        const raw = await readFile(join(dir, name), "utf8").catch(() => null);
        // Unreadable record: cannot prove it names nothing, so protect everything.
        if (raw === null) return new Set(candidates);
        for (const path of candidates) if (raw.includes(JSON.stringify(path))) referenced.add(path);
      }
    }
    return referenced;
  }

  /** Remove a worktree (cleanup/recovery). Optionally keep the branch for lineage. */
  async removeWorktree(
    info: WorktreeInfo,
    opts: { keepBranch?: boolean; cleanupIdentity?: { missionId: string; repoId: string } } = {},
    guard?: GitMutationGuard,
    hooks: WorktreeRemovalHooks = {},
  ): Promise<void> {
    return this.serialize(() =>
      this.withWorktreeSection(guard, async () => {
        let pending: PendingBranchCleanup | undefined;
        if (!opts.keepBranch && opts.cleanupIdentity) {
          const inventory = await this.loadPendingBranchCleanupInventory(
            opts.cleanupIdentity.missionId,
            opts.cleanupIdentity.repoId,
          );
          if (inventory.diagnostics.length > 0) {
            throw new Error(
              `cleanup journal identity is corrupt; refusing Git mutation: ${inventory.diagnostics
                .map((diagnostic) => `${diagnostic.file}: ${diagnostic.reason}`)
                .join("; ")}`,
            );
          }
          pending = inventory.records.find((record) => record.branch === info.branch && record.path === info.path);
          const expectedJournal = join(
            await this.candidateStateDir(false),
            this.branchCleanupStateName({ ...opts.cleanupIdentity, path: info.path, branch: info.branch }),
          );
          if (!pending) {
            try {
              await access(expectedJournal);
              throw new Error("cleanup journal canonical filename does not match its payload identity");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
          }
          if (inventory.records.length > 0 && !pending) {
            throw new Error(
              `cleanup ownership does not match the requested repository worktree path and branch${await this.inProgressHint(info.path)}`,
            );
          }
          if (!pending) {
            pending = {
              ...opts.cleanupIdentity,
              path: info.path,
              branch: info.branch,
              state: "intent",
              updatedAt: new Date().toISOString(),
            };
            await this.persistPendingBranchCleanup(pending, guard);
            await hooks.afterIntent?.();
          }
        }
        if (!pending || pending.state === "intent") {
          let worktreeExists = true;
          try {
            await access(info.path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") worktreeExists = false;
            else throw error;
          }
          if (worktreeExists) {
            const listed = await this.git(["worktree", "list", "--porcelain"], { preserveStdout: true });
            if (listed.code !== 0) throw new Error(`cleanup ownership lookup failed: ${listed.stderr}`);
            const expectedBranch = `refs/heads/${info.branch}`;
            const entries = listed.stdout.split(/\n\n+/);
            const pathEntry = entries.find((entry) => entry.split("\n").includes(`worktree ${info.path}`));
            if (!pathEntry) {
              // ORPHANED worktree: the git metadata is gone (e.g. the primary
              // checkout's `.git/worktrees` was lost). `git worktree list` no
              // longer sees it, so `git worktree remove` would fail. Recover by
              // removing the leftover working directory safely, never the primary.
              // Pending-cleanup recovery only: a worktree-shaped checkout of another
              // root is not ours to delete, so skip it. Anything else still throws.
              if (
                !(
                  opts.cleanupIdentity &&
                  !this.isOwnWorktreePath(info.path) &&
                  this.hasWorktreeShape(info.path, info.branch)
                )
              ) {
                this.assertSafeWorktreePath(info.path);
                guard?.assertAuthoritative();
                // No git metadata left to judge it by: move it aside (data kept)
                // instead of deleting it.
                await this.moveAsideOrphan(info.path);
              }
            } else if (!pathEntry.split("\n").includes(`branch ${expectedBranch}`)) {
              throw new Error(
                `cleanup ownership does not match an exact repository worktree path and branch mapping${await this.inProgressHint(info.path)}`,
              );
            } else {
              guard?.assertAuthoritative();
              // Plain remove after checking for ignored user files too (git deletes those
              // silently); a refusal surfaces so the worktree (and its branch) is kept.
              const refusal = await this.removeWorktreeChecked(info.path, guard);
              if (refusal !== null) {
                throw new Error(
                  `git worktree remove failed for ${info.path} (refused; worktree and branch ${info.branch} kept): ${refusal}`,
                );
              }
            }
          }
          // Targeted, for the same reason creation is: a global prune here would
          // be able to delete a concurrently-created sibling's administration.
          guard?.assertAuthoritative();
          // Skipped while the directory is still there (a foreign worktree-shaped checkout was left alone):
          // its admin dir, if any, belongs to a live worktree.
          if (
            !(await lstat(info.path).then(
              () => true,
              () => false,
            ))
          ) {
            const keptAdmin = await this.forgetWorktreeAdmin(info.path);
            if (keptAdmin !== null) {
              throw new Error(
                `worktree administration of ${info.path} kept (branch ${info.branch} kept): ${keptAdmin}`,
              );
            }
          }
          if (pending) {
            pending = { ...pending, state: "worktree_removed", updatedAt: new Date().toISOString() };
            await this.persistPendingBranchCleanup(pending, guard);
            await hooks.afterWorktreeRemoved?.();
          }
        }
        if (!opts.keepBranch && (!pending || pending.state === "worktree_removed")) {
          const branchExists = (await this.resolveCommit(info.branch)) !== null;
          if (branchExists) {
            guard?.assertAuthoritative();
            const deleted = hooks.deleteBranch
              ? await hooks.deleteBranch()
              : ((await this.deleteOrPreserveBranchLocked(info.branch, guard)) ?? { stdout: "", stderr: "", code: 0 });
            if (deleted.code !== 0) {
              throw new Error(`git branch delete failed for ${info.branch}: ${deleted.stderr || deleted.stdout}`);
            }
          }
          if (pending) {
            pending = { ...pending, state: "branch_deleted", updatedAt: new Date().toISOString() };
            await this.persistPendingBranchCleanup(pending, guard);
            await hooks.afterBranchDeleted?.();
          }
        }
        if (pending?.state === "branch_deleted") {
          guard?.assertAuthoritative();
          await rm(join(await this.candidateStateDir(), this.branchCleanupStateName(pending)), { force: true });
        }
      }),
    );
  }

  /**
   * The most recent commits, newest first.
   *
   * Uses a unit-separator between fields rather than a printable delimiter,
   * because commit subjects routinely contain every punctuation character a
   * naive split would choke on.
   */
  /** Noncritical panel-only best effort; an unavailable history renders as no rows. */
  async recentCommits(limit = 5): Promise<Array<{ sha: string; subject: string; relative: string }>> {
    const r = await this.git(["--no-pager", "log", `-n${Math.max(1, limit)}`, "--format=%h%x1f%s%x1f%cr"]);
    if (r.code !== 0) return [];
    const out: Array<{ sha: string; subject: string; relative: string }> = [];
    for (const line of r.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [sha, subject, relative] = line.split("\x1f");
      if (!sha || !subject) continue;
      out.push({ sha, subject, relative: relative ?? "" });
    }
    return out;
  }

  /**
   * Per-file added/removed line counts for the working tree.
   *
   * `--numstat` rather than parsing a diff: it is one line per file, and it
   * reports `-` for binary files instead of a count, which is a distinction the
   * panel should show rather than render as zero.
   */
  /** Noncritical panel-only best effort; failure renders no statistics. */
  async diffStats(): Promise<Map<string, { added: number; removed: number; binary: boolean }>> {
    const out = new Map<string, { added: number; removed: number; binary: boolean }>();
    const r = await this.git(["--no-pager", "diff", "--numstat", "HEAD"]);
    if (r.code !== 0) return out;
    for (const line of r.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [added, removed, ...rest] = line.split("\t");
      const path = rest.join("\t");
      if (!path) continue;
      const binary = added === "-" || removed === "-";
      out.set(path, {
        added: binary ? 0 : Number.parseInt(added ?? "0", 10) || 0,
        removed: binary ? 0 : Number.parseInt(removed ?? "0", 10) || 0,
        binary,
      });
    }
    return out;
  }

  /** Move an orphaned worktree directory to `<parent>/.pi-eng-trash/<ts>-<name>`; never deletes. */
  private async moveAsideOrphan(path: string): Promise<void> {
    const admin = await this.findAdminDir(path);
    const busy = admin === null ? null : await this.inProgressReason(admin, path);
    if (busy !== null) throw new Error(`refusing to move ${path} aside (kept): ${busy}`);
    const trash = join(dirname(path), ".pi-eng-trash");
    if ((await lstat(trash).catch(() => null))?.isSymbolicLink()) {
      throw new Error(`${trash} is a symbolic link; refusing to move ${path} into it (kept)`);
    }
    await mkdir(trash, { recursive: true });
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d+Z$/, "Z");
    await rename(path, join(trash, `${stamp}-${basename(path)}`));
  }

  /**
   * Controlled promotion: merge a verified candidate branch into the incumbent
   * (current) branch and update the working tree. The worker never writes to the
   * incumbent directly (INV-003); this is the runtime's evidence-gated merge.
   * Returns false (without mutating state) if the merge would conflict.
   */
  async mergeBranch(
    branch: string,
    guard?: GitMutationGuard,
  ): Promise<{ merged: boolean; conflict: boolean; reason: string | null }> {
    await this.assertPromotionUnlocked();
    guard?.assertAuthoritative();
    const r = await this.git([
      ...(await this.fallbackIdentityArgs()),
      "--no-pager",
      "merge",
      "--no-ff",
      "-m",
      `promote ${branch}`,
      branch,
    ]);
    if (r.code === 0) return { merged: true, conflict: false, reason: null };
    const conflicted = r.stdout.includes("CONFLICT") || r.stderr.includes("CONFLICT");
    const reason = (r.stderr || r.stdout || "merge failed").split("\n")[0]?.slice(0, 200) ?? "merge failed";
    if (conflicted) {
      // Keep the incumbent immutable: abort the merge.
      guard?.assertAuthoritative();
      await this.git(["merge", "--abort"]).catch(() => {});
    }
    return { merged: false, conflict: conflicted, reason };
  }

  async commitAll(path: string, message: string, guard?: GitMutationGuard): Promise<void> {
    await this.assertPromotionUnlocked();
    guard?.assertAuthoritative();
    await this.git(["-C", path, "add", "-A"]);
    guard?.assertAuthoritative();
    const r = await this.git(["-C", path, "commit", "-m", message]);
    if (r.code !== 0) throw new Error(`git commit failed: ${r.stderr}`);
  }

  /** Unified diff between two commits (or base and worktree HEAD). */
  async captureDiff(baseCommit: string, headCommit: string): Promise<string> {
    const args = ["diff", baseCommit, headCommit, "--", ":!package-lock.json"];
    const r = this.requireQuery(await this.git(args), "candidate diff capture", args);
    return r.stdout;
  }

  async changedFiles(baseCommit: string, headCommit: string): Promise<string[]> {
    const args = ["diff", "--no-renames", "--name-only", "-z", baseCommit, headCommit];
    const r = this.requireQuery(
      await this.git(args, {
        preserveStdout: true,
      }),
      "changed-file query",
      args,
    );
    return r.stdout ? r.stdout.split("\0").filter(Boolean) : [];
  }

  /**
   * Files under `paths` that changed since `commit` (committed AND uncommitted).
   * Used for impact-based roadmap-evidence invalidation (spec §10): conservative,
   * path-scoped, and model-free. `paths` may be git pathspecs (globs). An empty
   * `paths` matches everything.
   */
  async changedPathsSince(commit: string, paths: string[]): Promise<string[]> {
    // Fail-safe: an empty/placeholder/unknown commit is never "fresh". Evidence
    // MUST bind to a real commit SHA (roadmap spec §9); on any git error we treat
    // the scope as changed (stale) rather than silently fresh.
    if (!commit) return paths.length ? [...paths] : ["<unbound-evidence>"];
    const spec = paths.length ? ["--", ...paths] : [];
    const committed = await this.git(["diff", "--name-only", `${commit}..HEAD`, ...spec]);
    const uncommitted = await this.git(["status", "--porcelain", ...spec]);
    if (committed.code !== 0 || uncommitted.code !== 0) {
      return paths.length ? [...paths] : ["<git-error>"];
    }
    const set = new Set<string>();
    // git diff --name-only prints bare filenames.
    if (committed.stdout) {
      for (const line of committed.stdout.split("\n")) {
        const f = line.trim();
        if (f) set.add(f);
      }
    }
    // git status --porcelain prefixes each line with "XY " (2 status chars + space).
    if (uncommitted.stdout) {
      for (const line of uncommitted.stdout.split("\n")) {
        if (!line.trim()) continue;
        const file = line.slice(3).trim();
        if (file) set.add(file);
      }
    }
    return [...set];
  }
}
