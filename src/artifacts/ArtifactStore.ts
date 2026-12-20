import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  type BigIntStats,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { type FileHandle, link, lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { ArtifactMeta } from "../core/types.ts";
import { ExclusiveFileLock } from "../platform/eventstore/fileLock.ts";
import {
  LOCK_DOMAIN_RECORD,
  LOCK_DOMAIN_TOKEN,
  type LockDomainRecord,
  type LockDomainRestampInfo,
  type PathIdentity,
  classifyLockDomainDrift,
  classifyPathIdentity,
  lockDomainIntegrityError,
  parseLockDomainRecord,
  restampLockDomainRecord,
  serializeLockDomainRecord,
} from "./lockDomain.ts";

type StoredArtifactMeta = ArtifactMeta & { sha256: string; immutable?: true };
type ArtifactTransaction =
  | { version: 1; operation: "put"; category: string; id: string; content: string; meta: StoredArtifactMeta }
  | { version: 1; operation: "delete"; category: string; id: string };
type ArtifactOperation = "scan" | "recovery" | "read" | "write" | "delete" | "verify";

export interface ArtifactStoreHooks {
  /** Exercise Darwin's real pathname operations in a Linux node:test child. */
  pathnameFallbackForTests?: true;
  /** Deterministic directory-swap injection point used by integrity tests. */
  afterCategoryOpened?: (operation: ArtifactOperation, category: string) => void;
  /** Deterministic lock-owner injection point used by integrity tests. */
  afterKeyLockAcquired?: (key: string) => Promise<void> | void;
  /** Deterministic lock-directory swap injection after its descriptor is pinned. */
  afterLockDirectoryOpened?: () => void;
  /** Deterministic race and crash boundaries for the root-authoritative lock-domain bootstrap. */
  afterLockBootstrapAbsenceObserved?: () => void;
  beforeLockBootstrapClaim?: () => void;
  afterLockBootstrapPrepared?: () => void;
  /** Deterministic substitution/crash point after the created inode is durably bound but before it is opened. */
  afterLockDirectoryCreatedBeforeOpen?: () => void;
  afterLockDirectoryCreated?: () => void;
  afterLockBootstrapBound?: () => void;
  afterLockDomainPublished?: () => void;
  /**
   * A durable lock-domain record's device stamp was rewritten because the lock
   * root moved to a new mount generation (same inode, ownership, mode and domain
   * token). Audit hook only: continuity is already proven before it fires.
   */
  afterLockDomainRestamped?: (info: LockDomainRestampInfo) => void;
  /** Deterministic crash injection after the durable journal is published. */
  afterJournalCommitted?: (key: string) => Promise<void> | void;
  /** Deterministic delete crash injection after final-file removals are durable. */
  afterDeleteFilesSynced?: (key: string) => Promise<void> | void;
  /** Deterministic delete crash injection after journal removal, before its directory fsync. */
  afterDeleteJournalRemoved?: (key: string) => Promise<void> | void;
}

const CANONICAL_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const IMMUTABLE_ID = /^.+-([a-f0-9]{64})-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const LOCK_WAIT_MS = 10_000;
const PAGE_BUFFER_BYTES = 64 * 1024;
const MAX_PAGE_INDEXES = 16;
const MAX_PAGE_CHECKPOINTS = 1024;

interface PageCheckpoint {
  byteOffset: number;
  charOffset: number;
}

interface VerifiedPageIndex {
  signature: string;
  sha256: string;
  checkpoints: PageCheckpoint[];
}

function fileSignature(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function assertContentFile(stat: BigIntStats, size: number, key: string): void {
  if (!stat.isFile() || stat.nlink !== 1n)
    throw integrityError(`artifact content ${key} is not a private regular file`);
  if (stat.size !== BigInt(size)) throw integrityError(`artifact content size mismatch for ${key}`);
}

// Do not split a potentially incomplete UTF-8 sequence between independently
// decoded chunks. Deferring malformed prefixes also preserves Buffer.toString's
// replacement-character behavior once their following bytes are available.
function completeUtf8Prefix(bytes: Buffer): number {
  let lead = bytes.length - 1;
  while (lead >= Math.max(0, bytes.length - 4) && (bytes[lead]! & 0xc0) === 0x80) lead--;
  if (lead < 0) return bytes.length;
  const byte = bytes[lead]!;
  const length =
    byte >= 0xc2 && byte <= 0xdf ? 2 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 1;
  return bytes.length - lead < length ? lead : bytes.length;
}
const LOCK_BOOTSTRAP_BIND_WAIT_MS = 1_000;
const LOCK_BOOTSTRAP_RECORD = ".artifact-lock-bootstrap.json";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function integrityError(message: string): Error {
  return new Error(`ARTIFACT INTEGRITY: ${message}`);
}

/**
 * Refuse a pathname that no longer names the pinned directory (#731).
 *
 * The message carries both identities because the absence of them is what made
 * #731 undiagnosable: the refusal said only "identity changed", so the operator
 * had to guess which of four assertions fired, and could not tell a substituted
 * directory from a mount generation from the output.
 */
function pinningRefusal(identityMessage: string, expected: PathIdentity, actual: PathIdentity): Error {
  return lockDomainIntegrityError(
    `${identityMessage} (inode ${expected.ino} on device ${expected.dev} is not the directory at inode ${actual.ino} on device ${actual.dev}; a substituted directory is not the same store)`,
    "PATH_PIN_SUBSTITUTED",
  );
}

function assertCanonicalSegment(value: string, field: string): void {
  if (
    !CANONICAL_SEGMENT.test(value) ||
    value === "." ||
    value === ".." ||
    value.includes("%") ||
    value.includes("/") ||
    value.includes("\\")
  ) {
    throw new Error(`${field} must be one canonical artifact path segment`);
  }
}

function publicMeta(meta: StoredArtifactMeta | ArtifactMeta): Readonly<ArtifactMeta> {
  return Object.freeze({
    id: meta.id,
    category: meta.category,
    uri: meta.uri,
    size: meta.size,
    created_at: meta.created_at,
    summary: meta.summary,
  });
}

function digest(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

/**
 * Secure path for a pinned directory descriptor.
 *
 * Linux: /proc/self/fd/<fd> resolves to the exact pinned inode, so every
 * operation stays anchored to the directory that was opened even if the
 * path is swapped out from under it.
 *
 * Other platforms: the descriptor-relative projection does not exist, so the
 * canonical absolute path is used instead. macOS cannot substitute `/dev/fd/<fd>`:
 * its fdesc layer resolves the pathname the descriptor was opened with, and
 * `readdir`/`open` under `/dev/fd/<fd>` fail (ENOTDIR/ENOENT), so it carries no
 * inode pinning. True descriptor-relative opens there would need native
 * `openat(dirfd, segment, O_NOFOLLOW)`, which Node does not expose.
 *
 * Callers MUST therefore pair every open with assertPathPinned (async) /
 * assertPathPinnedSync so a path that no longer resolves to the descriptor's
 * inode is detected and the store fails closed. The platform-independent
 * invariant is that a swapped directory is never operated on: Linux keeps the
 * operation on the pinned inode, other platforms refuse it. A device-only
 * difference is NOT a refusal there — `st_dev` is a mount-generation stamp, not
 * identity (`lockDomain.ts`) — which is what lets a store survive the APFS
 * volume rollover an OS update leaves behind (#731). The remaining
 * integrity layers (canonical segments, O_NOFOLLOW on every open,
 * trusted-directory assertions, realpath identity checks, exclusive locks,
 * sha256 digests) are platform-independent and stay in force. Reaching the
 * refuse-path race on macOS needs an attacker who already shares the store
 * owner's uid (or root), since the store asserts uid ownership and rejects
 * group/other-writable directories; Linux additionally survives that class.
 */
class ArtifactPaths {
  readonly descriptorRelative: boolean;
  constructor(hooks: ArtifactStoreHooks) {
    if (process.platform !== "linux" && process.platform !== "darwin") {
      throw integrityError(
        `secure descriptor-relative artifact access requires Linux /proc/self/fd or the darwin fallback (platform ${process.platform})`,
      );
    }
    const testFallback =
      process.env.NODE_TEST_CONTEXT &&
      Object.hasOwn(hooks, "pathnameFallbackForTests") &&
      hooks.pathnameFallbackForTests === true;
    this.descriptorRelative = process.platform === "linux" && !testFallback;
  }

  securePath(fd: number, absolutePath: string): string {
    if (this.descriptorRelative) return `/proc/self/fd/${fd}`;
    return absolutePath;
  }

  async assertPathPinned(path: string, handle: FileHandle, identityMessage: string): Promise<void> {
    if (this.descriptorRelative) return; // the kernel pins the descriptor
    const expected = await handle.stat({ bigint: true });
    const actual = await lstat(path, { bigint: true });
    const drift = classifyPathIdentity({ dev: expected.dev, ino: expected.ino }, { dev: actual.dev, ino: actual.ino });
    if (drift.kind === "substituted") throw pinningRefusal(identityMessage, drift.expected, drift.actual);
    // `mount_generation` is tolerated on purpose. The invariant this assertion
    // protects is that a swapped-out directory is never operated on, and the inode
    // is what carries it: a name that still resolves to the pinned inode names the
    // pinned directory, whatever mount it now resolves through. Requiring device
    // equality here contradicted `lockDomain.ts` — which states that `st_dev` is a
    // mount-generation stamp, not identity — and it ran BEFORE `validateLockDomain`
    // could classify the same difference as a mount generation and re-stamp it, so
    // every store on a host whose volume generation moved was refused (#731).
    // Substitution by re-mounting a look-alike directory stays covered: the lock
    // root must still carry its domain token, be mode 0700 owned by us, and match
    // the inode the durable record names.
  }

  assertPathPinnedSync(path: string, fd: number, identityMessage: string): void {
    if (this.descriptorRelative) return; // the kernel pins the descriptor
    const expected = fstatSync(fd, { bigint: true });
    const actual = lstatSync(path, { bigint: true });
    const drift = classifyPathIdentity({ dev: expected.dev, ino: expected.ino }, { dev: actual.dev, ino: actual.ino });
    if (drift.kind === "substituted") throw pinningRefusal(identityMessage, drift.expected, drift.actual);
    // Mount-generation drift is tolerated for the reason given on `assertPathPinned`.
  }

  /**
   * Resolve the name a pinned directory currently carries, among the candidate
   * names it may legally occupy (a concurrent opener may have renamed the
   * staging directory to its final name between our open and this call). Linux
   * ignores the candidates: the descriptor-relative projection is authoritative.
   */
  async locatePinnedDirectory(handle: FileHandle, ...candidates: string[]): Promise<string> {
    if (this.descriptorRelative) return candidates[0]!;
    const expected = await handle.stat({ bigint: true });
    const want: PathIdentity = { dev: expected.dev, ino: expected.ino };
    // A candidate on the same device is preferred; a candidate that is the same
    // inode on another device is the same directory under a new mount generation
    // and is accepted only when nothing exact matched (#731 — the old equality
    // test here refused a healthy store after an APFS volume rollover).
    let drifted: string | undefined;
    for (const candidate of candidates) {
      try {
        const actual = await lstat(candidate, { bigint: true });
        const drift = classifyPathIdentity(want, { dev: actual.dev, ino: actual.ino });
        if (drift.kind === "match") return candidate;
        if (drift.kind === "mount_generation" && !drifted) drifted = candidate;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    if (drifted) return drifted;
    throw integrityError("pinned artifact directory is no longer reachable by name");
  }
}

function assertTrustedDirectory(stat: { isDirectory(): boolean; uid: number; mode: number }, label: string): void {
  if (!stat.isDirectory()) throw integrityError(`${label} is not a directory`);
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw integrityError(`${label} is not owned by the current user`);
  }
  if ((stat.mode & 0o022) !== 0) throw integrityError(`${label} is writable by another user`);
}

interface OpenCategory {
  root: FileHandle;
  category: FileHandle;
  path: string;
  category_name: string;
}

interface DirectoryIdentity {
  device: bigint;
  inode: bigint;
}

type LockBootstrapRecord =
  | { version: 1; phase: "prepared"; token: string }
  | ({ version: 1; phase: "bound"; token: string } & DirectoryIdentity);

function parseLockBootstrapRecord(contents: string): LockBootstrapRecord {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw integrityError("artifact lock bootstrap marker is corrupt");
  }
  const candidate = value as Partial<{
    version: number;
    phase: string;
    token: string;
    device: string;
    inode: string;
  }>;
  if (candidate.version !== 1 || !UUID.test(candidate.token ?? "")) {
    throw integrityError("artifact lock bootstrap marker is corrupt");
  }
  if (candidate.phase === "prepared" && candidate.device === undefined && candidate.inode === undefined) {
    return { version: 1, phase: "prepared", token: candidate.token! };
  }
  if (
    candidate.phase === "bound" &&
    typeof candidate.device === "string" &&
    /^\d+$/.test(candidate.device) &&
    typeof candidate.inode === "string" &&
    /^\d+$/.test(candidate.inode)
  ) {
    return {
      version: 1,
      phase: "bound",
      token: candidate.token!,
      device: BigInt(candidate.device),
      inode: BigInt(candidate.inode),
    };
  }
  throw integrityError("artifact lock bootstrap marker is corrupt");
}

function sameLockBootstrapRecord(left: LockBootstrapRecord, right: LockBootstrapRecord): boolean {
  return (
    left.phase === right.phase &&
    left.token === right.token &&
    (left.phase === "prepared" ||
      (right.phase === "bound" && left.device === right.device && left.inode === right.inode))
  );
}

/**
 * Filesystem-backed lazy artifact store (spec §25, AC-010).
 * Startup validates metadata, file sizes, and transaction recovery; content
 * digests are verified on content access, rather than reading historical blobs.
 */
export class ArtifactStore {
  private readonly paths: ArtifactPaths;
  private readonly root: string;
  private readonly rootReal: string;
  private readonly hooks: ArtifactStoreHooks;
  private readonly index = new Map<string, Readonly<ArtifactMeta>>();
  private readonly immutableKeys = new Set<string>();
  private lockDomain?: LockDomainRecord;
  private readonly pageIndexes = new Map<string, VerifiedPageIndex>();

  private constructor(root: string, rootReal: string, hooks: ArtifactStoreHooks, paths: ArtifactPaths) {
    this.paths = paths;
    this.root = root;
    this.rootReal = rootReal;
    this.hooks = hooks;
  }

  static async create(root: string, hooks: ArtifactStoreHooks = {}): Promise<ArtifactStore> {
    const paths = new ArtifactPaths(hooks);
    const canonicalRoot = resolve(root);
    await mkdir(canonicalRoot, { recursive: true, mode: 0o700 });
    const rootHandle = await open(canonicalRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    let rootReal: string;
    try {
      assertTrustedDirectory(await rootHandle.stat(), "artifact root");
      await paths.assertPathPinned(canonicalRoot, rootHandle, "artifact root identity changed");
      rootReal = await realpath(paths.securePath(rootHandle.fd, canonicalRoot));
    } finally {
      await rootHandle.close();
    }
    const store = new ArtifactStore(canonicalRoot, rootReal, hooks, paths);
    await store.ensureLockRoot();
    await store.scan();
    return store;
  }

  private key(category: string, id: string): string {
    assertCanonicalSegment(category, "artifact category");
    assertCanonicalSegment(id, "artifact id");
    return `${category}/${id}`;
  }

  private uri(category: string, id: string): string {
    return `artifact://${this.key(category, id)}`;
  }

  private parseUri(uri: string): { category: string; id: string; key: string } {
    const match = /^artifact:\/\/([^/]+)\/([^/]+)$/.exec(uri);
    if (!match) throw new Error("artifact URI must contain exactly two canonical artifact path segments");
    const category = match[1]!;
    const id = match[2]!;
    return { category, id, key: this.key(category, id) };
  }

  private async openRoot(): Promise<FileHandle> {
    const handle = await open(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      assertTrustedDirectory(await handle.stat(), "artifact root");
      await this.paths.assertPathPinned(this.root, handle, "artifact root identity changed");
      if ((await realpath(this.paths.securePath(handle.fd, this.root))) !== this.rootReal)
        throw integrityError("artifact root identity changed");
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  private async openCategory(
    category: string,
    create: boolean,
    operation: ArtifactOperation,
    suppliedRoot?: FileHandle,
  ): Promise<OpenCategory | undefined> {
    assertCanonicalSegment(category, "artifact category");
    const root = suppliedRoot ?? (await this.openRoot());
    const ownsRoot = !suppliedRoot;
    const path = `${this.paths.securePath(root.fd, this.rootReal)}/${category}`;
    try {
      if (create) {
        try {
          await mkdir(path, { mode: 0o700 });
          await root.sync();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      let categoryHandle: FileHandle;
      try {
        categoryHandle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      } catch (error) {
        if (!create && isMissing(error)) {
          if (ownsRoot) await root.close();
          return undefined;
        }
        if (["ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          throw integrityError(`artifact category ${category} is a symlink or unsafe path`);
        }
        throw error;
      }
      try {
        assertTrustedDirectory(await categoryHandle.stat(), `artifact category ${category}`);
        await this.paths.assertPathPinned(path, categoryHandle, `artifact category ${category} identity changed`);
        if (
          (await realpath(this.paths.securePath(categoryHandle.fd, resolve(this.rootReal, category)))) !==
          resolve(this.rootReal, category)
        ) {
          throw integrityError(`artifact category ${category} identity changed`);
        }
        this.hooks.afterCategoryOpened?.(operation, category);
        return {
          root,
          category: categoryHandle,
          path: this.paths.securePath(categoryHandle.fd, resolve(this.rootReal, category)),
          category_name: category,
        };
      } catch (error) {
        await categoryHandle.close();
        throw error;
      }
    } catch (error) {
      if (ownsRoot) await root.close();
      throw error;
    }
  }

  /**
   * Re-anchor a previously opened category before any file I/O under it.
   *
   * Linux needs no re-check: the category path is the descriptor-relative
   * projection of the pinned inode. On other platforms the path is plain, so
   * a directory swapped in after the open must be detected before we read
   * or write through it; every attempt re-verifies the exact inode.
   */
  private async assertCategoryPinned(opened: OpenCategory): Promise<void> {
    if (this.paths.descriptorRelative) return;
    const expected = await opened.category.stat({ bigint: true });
    let actual;
    try {
      actual = await lstat(opened.path, { bigint: true });
    } catch (error) {
      if (isMissing(error)) throw integrityError(`artifact category ${opened.category_name} identity changed`);
      throw error;
    }
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw integrityError(`artifact category ${opened.category_name} identity changed`);
    }
  }

  private async closeCategory(opened: OpenCategory): Promise<void> {
    await opened.category.close();
    await opened.root.close();
  }

  private async ensureLockRoot(): Promise<void> {
    const root = await this.openRoot();
    let stagedHandle: FileHandle | undefined;
    try {
      const path = `${this.paths.securePath(root.fd, this.rootReal)}/.artifact-locks`;
      let existingRecord = await this.readLockDomainRecord(root);
      let bootstrap = await this.readLockBootstrapRecord(root);
      if (existingRecord && bootstrap) {
        await this.removeLockBootstrapRecord(root, bootstrap);
        bootstrap = undefined;
      }
      let createdLockRoot = false;
      if (!existingRecord && !bootstrap) {
        this.hooks.afterLockBootstrapAbsenceObserved?.();
        try {
          await lstat(path);
          const currentBootstrap = await this.readLockBootstrapRecord(root);
          const durable = await this.readLockDomainRecord(root);
          if (durable) {
            existingRecord = durable;
          } else if (currentBootstrap) {
            bootstrap = currentBootstrap;
          } else {
            throw integrityError("artifact lock root is unproven without a durable bootstrap marker");
          }
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
        if (!existingRecord) {
          const token = randomUUID();
          const stagingPath = `${this.paths.securePath(root.fd, this.rootReal)}/.artifact-locks.stage.${token}`;
          await mkdir(stagingPath, { mode: 0o700 });
          stagedHandle = await open(stagingPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          await this.paths.assertPathPinned(stagingPath, stagedHandle, "staged artifact lock root identity changed");
          assertTrustedDirectory(await stagedHandle.stat(), "staged artifact lock root");
          const stagedIdentity = await stagedHandle.stat({ bigint: true });
          await this.ensureLockDomainToken(stagedHandle, token, stagingPath);
          const proposed: LockBootstrapRecord = {
            version: 1,
            phase: "bound",
            token,
            device: stagedIdentity.dev,
            inode: stagedIdentity.ino,
          };
          this.hooks.beforeLockBootstrapClaim?.();
          const claim = await this.claimLockBootstrapRecord(root, proposed);
          bootstrap = claim.record;
          if (!claim.claimed) {
            await stagedHandle.close();
            stagedHandle = undefined;
            await rm(stagingPath, { recursive: true, force: true });
          }
          const durable = await this.readLockDomainRecord(root);
          if (durable) {
            await this.removeLockBootstrapRecord(root, claim.record);
            if (claim.claimed && stagedHandle) {
              await stagedHandle.close();
              stagedHandle = undefined;
              await rm(stagingPath, { recursive: true, force: true });
            }
            bootstrap = undefined;
            existingRecord = durable;
          } else if (claim.claimed) {
            this.hooks.afterLockBootstrapPrepared?.();
            this.hooks.afterLockBootstrapBound?.();
          }
        }
      }
      let createdIdentity: { dev: bigint; ino: bigint } | undefined;
      // Compatibility recovery for a prepared marker written by an older
      // release. New bootstraps stage and pin the directory before publishing
      // a bound marker, so no fresh crash can land in this ambiguous state.
      if (!existingRecord && bootstrap?.phase === "prepared") {
        try {
          await mkdir(path, { mode: 0o700 });
          createdLockRoot = true;
          await root.sync();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        if (createdLockRoot) {
          createdIdentity = await lstat(path, { bigint: true });
          bootstrap = {
            version: 1,
            phase: "bound",
            token: bootstrap.token,
            device: createdIdentity.dev,
            inode: createdIdentity.ino,
          };
          await this.writeLockBootstrapRecord(root, bootstrap);
          this.hooks.afterLockBootstrapBound?.();
        } else {
          bootstrap = await this.waitForBoundLockBootstrap(root, bootstrap.token);
        }
      }
      let handle: FileHandle;
      if (!existingRecord && bootstrap?.phase === "bound" && !createdLockRoot) {
        const stagingPath = `${this.paths.securePath(root.fd, this.rootReal)}/.artifact-locks.stage.${bootstrap.token}`;
        if (!stagedHandle) {
          try {
            stagedHandle = await open(stagingPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            await this.paths.assertPathPinned(stagingPath, stagedHandle, "staged artifact lock root identity changed");
          } catch (error) {
            if (!isMissing(error)) throw error;
          }
        }
        if (stagedHandle) {
          assertTrustedDirectory(await stagedHandle.stat(), "staged artifact lock root");
          const stagedIdentity = await stagedHandle.stat({ bigint: true });
          if (stagedIdentity.dev !== bootstrap.device || stagedIdentity.ino !== bootstrap.inode) {
            throw integrityError("artifact lock root bootstrap identity changed");
          }
          // The staged directory may be renamed to its final name by a
          // concurrent opener at any moment; the token lives with the inode,
          // not the name. Every attempt re-resolves the descriptor's current
          // name (identity-verified), so a swap still fails closed; a plain
          // rename is retried once the new name is stable.
          let boundToken: string;
          for (let attempt = 0; ; attempt += 1) {
            const tokenBase = await this.paths.locatePinnedDirectory(stagedHandle, stagingPath, path);
            try {
              boundToken = await this.readLockDomainToken(stagedHandle, tokenBase);
              break;
            } catch (error) {
              if (
                attempt >= 1 ||
                !(error instanceof Error) ||
                !/artifact lock domain token is missing/i.test(error.message)
              ) {
                throw error;
              }
              await delay(5);
            }
          }
          if (boundToken !== bootstrap.token) {
            throw integrityError("artifact lock root bootstrap token changed");
          }
          let exactInodeAlreadyPublished = false;
          try {
            const namedIdentity = await lstat(path, { bigint: true });
            if (namedIdentity.dev !== stagedIdentity.dev || namedIdentity.ino !== stagedIdentity.ino) {
              throw integrityError("artifact lock root path was substituted during bootstrap");
            }
            exactInodeAlreadyPublished = true;
          } catch (error) {
            if (!isMissing(error)) throw error;
          }
          if (!exactInodeAlreadyPublished) {
            try {
              await rename(stagingPath, path);
              await root.sync();
            } catch (error) {
              if (!isMissing(error)) throw error;
              const namedIdentity = await lstat(path, { bigint: true }).catch(() => undefined);
              if (namedIdentity?.dev !== stagedIdentity.dev || namedIdentity.ino !== stagedIdentity.ino) {
                throw integrityError("artifact lock root path was substituted during bootstrap");
              }
            }
          }
          createdLockRoot = true;
          createdIdentity = stagedIdentity;
          handle = stagedHandle;
          stagedHandle = undefined;
          this.hooks.afterLockDirectoryCreatedBeforeOpen?.();
        } else {
          handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        }
      } else {
        try {
          handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        } catch (error) {
          if (existingRecord && isMissing(error)) throw integrityError("artifact lock root identity changed");
          throw error;
        }
      }
      try {
        assertTrustedDirectory(await handle.stat(), "artifact lock root");
        await this.paths.assertPathPinned(path, handle, "artifact lock root identity changed");
        if (
          (await realpath(this.paths.securePath(handle.fd, resolve(this.rootReal, ".artifact-locks")))) !==
          resolve(this.rootReal, ".artifact-locks")
        ) {
          throw integrityError("artifact lock root identity changed");
        }
        const identity = await handle.stat({ bigint: true });
        let record = existingRecord;
        if (!record) {
          if (!bootstrap) throw integrityError("artifact lock root bootstrap marker disappeared");
          if (bootstrap.phase !== "bound") throw integrityError("artifact lock root bootstrap was not bound");
          if (bootstrap.inode !== identity.ino) {
            throw integrityError(
              "artifact lock root bootstrap identity changed (the bound inode is not the lock directory)",
            );
          }
          if (bootstrap.device !== identity.dev) {
            // A bound marker written before a mount-generation change — the crash
            // window that spans a reboot or a `/pie update` APFS volume rollover.
            // Continuity is the token, which lives inside the directory, so only a
            // directory carrying exactly this token is the same lock root. The
            // durable record is then stamped from the live identity below.
            const boundToken = await this.readLockDomainToken(handle, path).catch(() => undefined);
            if (boundToken !== bootstrap.token) {
              throw integrityError(
                "artifact lock root bootstrap identity changed (the lock directory's domain token does not match the bound marker)",
              );
            }
          }
          if (createdIdentity && (createdIdentity.dev !== identity.dev || createdIdentity.ino !== identity.ino)) {
            throw integrityError("artifact lock root identity changed after creation");
          }
          // The bound marker makes a crash before token creation recoverable:
          // the descriptor must still be the exact inode recorded before the
          // token can be created through that descriptor.
          const token = await this.ensureLockDomainToken(handle, bootstrap.token, path);
          if (token !== bootstrap.token) throw integrityError("artifact lock root bootstrap token changed");
          if (createdLockRoot) {
            this.hooks.afterLockDirectoryCreated?.();
          }
          record = await this.publishLockDomainRecord(root, {
            version: 1,
            token,
            device: identity.dev,
            inode: identity.ino,
          });
          this.hooks.afterLockDomainPublished?.();
        }
        record = await this.validateLockDomain(handle, record, identity, path, root);
        if (bootstrap) {
          if (
            bootstrap.token !== record.token ||
            (bootstrap.phase === "bound" && (bootstrap.device !== record.device || bootstrap.inode !== record.inode))
          ) {
            const durable = await this.readLockDomainRecord(root);
            if (
              !durable ||
              durable.token !== record.token ||
              durable.device !== record.device ||
              durable.inode !== record.inode
            ) {
              throw integrityError("artifact lock root bootstrap does not match the durable domain");
            }
            await this.removeLockBootstrapRecord(root, bootstrap);
            bootstrap = undefined;
          }
          if (bootstrap) await this.removeLockBootstrapRecord(root, bootstrap);
        }
        // Re-resolve the name and require it to be the directory the durable
        // record names. A different inode is a substitution; a different device
        // is a mount generation, which validateLockDomain judges on the
        // continuity of inode, ownership, mode and domain token before it
        // re-stamps anything.
        const namedIdentity = await lstat(path, { bigint: true });
        record = await this.validateLockDomain(handle, record, namedIdentity, path, root);
        this.lockDomain = record;
      } finally {
        await handle.close();
      }
    } finally {
      if (stagedHandle) await stagedHandle.close();
      await root.close();
    }
  }

  private async readLockBootstrapRecord(root: FileHandle): Promise<LockBootstrapRecord | undefined> {
    const path = `${this.paths.securePath(root.fd, this.rootReal)}/${LOCK_BOOTSTRAP_RECORD}`;
    let handle: FileHandle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (stat.mode & 0o022) !== 0) throw integrityError("artifact lock bootstrap marker is unsafe");
      return parseLockBootstrapRecord(await handle.readFile({ encoding: "utf8" }));
    } finally {
      await handle.close();
    }
  }

  private async removeLockBootstrapRecord(root: FileHandle, expected: LockBootstrapRecord): Promise<boolean> {
    const path = `${this.paths.securePath(root.fd, this.rootReal)}/${LOCK_BOOTSTRAP_RECORD}`;
    let handle: FileHandle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (isMissing(error)) return true;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (stat.mode & 0o022) !== 0) {
        throw integrityError("artifact lock bootstrap marker is unsafe");
      }
      const identity = await handle.stat({ bigint: true });
      const current = parseLockBootstrapRecord(await handle.readFile({ encoding: "utf8" }));
      if (!sameLockBootstrapRecord(current, expected)) {
        return false;
      }
      const quarantine = `${this.paths.securePath(root.fd, this.rootReal)}/.${LOCK_BOOTSTRAP_RECORD}.${expected.token}.${randomUUID()}.cleanup`;
      try {
        await rename(path, quarantine);
      } catch (error) {
        if (isMissing(error)) return true;
        throw error;
      }
      const moved = await lstat(quarantine, { bigint: true });
      if (moved.dev !== identity.dev || moved.ino !== identity.ino) {
        try {
          await link(quarantine, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        return false;
      }
      await rm(quarantine, { force: true });
      await root.sync();
      return true;
    } finally {
      await handle.close();
    }
  }

  private async writeLockBootstrapRecord(root: FileHandle, record: LockBootstrapRecord): Promise<void> {
    const finalPath = `${this.paths.securePath(root.fd, this.rootReal)}/${LOCK_BOOTSTRAP_RECORD}`;
    const temporary = `${this.paths.securePath(root.fd, this.rootReal)}/.${LOCK_BOOTSTRAP_RECORD}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(
        `${JSON.stringify({
          ...record,
          ...(record.phase === "bound" ? { device: record.device.toString(), inode: record.inode.toString() } : {}),
        })}\n`,
        "utf8",
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, finalPath);
      await root.sync();
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async claimLockBootstrapRecord(
    root: FileHandle,
    record: LockBootstrapRecord,
  ): Promise<{ record: LockBootstrapRecord; claimed: boolean }> {
    const finalPath = `${this.paths.securePath(root.fd, this.rootReal)}/${LOCK_BOOTSTRAP_RECORD}`;
    const candidate = `${this.paths.securePath(root.fd, this.rootReal)}/.${LOCK_BOOTSTRAP_RECORD}.${process.pid}.${randomUUID()}.claim`;
    const handle = await open(
      candidate,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(
        `${JSON.stringify({
          ...record,
          ...(record.phase === "bound" ? { device: record.device.toString(), inode: record.inode.toString() } : {}),
        })}\n`,
        "utf8",
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(candidate, finalPath);
      await root.sync();
      return { record, claimed: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await this.readLockBootstrapRecord(root);
      if (!existing) {
        const durable = await this.readLockDomainRecord(root);
        if (durable) {
          return {
            record: {
              version: 1,
              phase: "bound",
              token: durable.token,
              device: durable.device,
              inode: durable.inode,
            },
            claimed: false,
          };
        }
        throw integrityError("artifact lock bootstrap marker disappeared during arbitration");
      }
      return { record: existing, claimed: false };
    } finally {
      await rm(candidate, { force: true });
    }
  }

  private async waitForBoundLockBootstrap(root: FileHandle, token: string): Promise<LockBootstrapRecord> {
    const deadline = Date.now() + LOCK_BOOTSTRAP_BIND_WAIT_MS;
    while (true) {
      const current = await this.readLockBootstrapRecord(root);
      const domain = await this.readLockDomainRecord(root);
      if (domain?.token === token) {
        return {
          version: 1,
          phase: "bound",
          token: domain.token,
          device: domain.device,
          inode: domain.inode,
        };
      }
      if (!current || current.token !== token) {
        throw integrityError("artifact lock root bootstrap authority changed");
      }
      if (current.phase === "bound") return current;
      if (Date.now() >= deadline) throw integrityError("artifact lock root domain token is missing");
      await delay(10);
    }
  }

  private async readLockDomainRecord(root: FileHandle): Promise<LockDomainRecord | undefined> {
    const path = `${this.paths.securePath(root.fd, this.rootReal)}/${LOCK_DOMAIN_RECORD}`;
    let handle: FileHandle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (stat.mode & 0o022) !== 0) {
        throw lockDomainIntegrityError("artifact lock domain record is unsafe", "LOCK_DOMAIN_RECORD_UNSAFE");
      }
      return parseLockDomainRecord(await handle.readFile({ encoding: "utf8" }));
    } finally {
      await handle.close();
    }
  }

  /**
   * @param lockRootBase the absolute path the descriptor points to (the
   * staging name while the directory is still staged). Linux ignores it: the
   * descriptor-relative projection is authoritative there.
   */
  private async ensureLockDomainToken(
    lockRoot: FileHandle,
    expectedToken?: string,
    lockRootBase: string = resolve(this.rootReal, ".artifact-locks"),
  ): Promise<string> {
    const path = `${this.paths.securePath(lockRoot.fd, lockRootBase)}/${LOCK_DOMAIN_TOKEN}`;
    const token = expectedToken ?? randomUUID();
    try {
      const handle = await open(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await handle.writeFile(`${token}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await lockRoot.sync();
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return this.readLockDomainToken(lockRoot, lockRootBase);
    }
  }

  private async readLockDomainToken(
    lockRoot: FileHandle,
    lockRootBase: string = resolve(this.rootReal, ".artifact-locks"),
  ): Promise<string> {
    let handle: FileHandle;
    try {
      handle = await open(
        `${this.paths.securePath(lockRoot.fd, lockRootBase)}/${LOCK_DOMAIN_TOKEN}`,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
    } catch (error) {
      if (isMissing(error)) throw integrityError("artifact lock domain token is missing");
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (stat.mode & 0o022) !== 0) throw integrityError("artifact lock domain token is unsafe");
      const token = (await handle.readFile({ encoding: "utf8" })).trim();
      if (!UUID.test(token)) throw integrityError("artifact lock domain token is corrupt");
      return token;
    } finally {
      await handle.close();
    }
  }

  private async publishLockDomainRecord(root: FileHandle, record: LockDomainRecord): Promise<LockDomainRecord> {
    const finalPath = `${this.paths.securePath(root.fd, this.rootReal)}/${LOCK_DOMAIN_RECORD}`;
    const candidate = `${this.paths.securePath(root.fd, this.rootReal)}/.${LOCK_DOMAIN_RECORD}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await open(
      candidate,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(serializeLockDomainRecord(record), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await link(candidate, finalPath);
      await root.sync();
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await this.readLockDomainRecord(root);
      if (!existing) throw integrityError("artifact lock domain record disappeared during publication");
      return existing;
    } finally {
      await rm(candidate, { force: true });
    }
  }

  /**
   * Assert that the lock root this store holds is the directory the durable
   * record names, and return the record that now authoritatively describes this
   * lock domain.
   *
   * Identity is the inode, the ownership/mode and above all the domain token —
   * which lives *inside* the lock directory, so a copied or substituted tree
   * cannot impersonate the store that created it. `device` is only a
   * mount-generation stamp: when inode, ownership, mode and token all still prove
   * continuity, a `st_dev` difference is a remount (APFS regenerates the volume
   * generation on OS updates, restores and `/pie update`), and the record is
   * re-stamped by compare-and-swap so a concurrent opener's stamp is never
   * silently lost. Every other difference fails closed, and nothing is rewritten
   * that continuity cannot prove.
   *
   * @param root the artifacts root descriptor; without it a mount generation
   *   cannot be recorded, so the open fails closed instead of drifting.
   */
  private async validateLockDomain(
    lockRoot: FileHandle,
    record: LockDomainRecord,
    suppliedIdentity?: { dev: bigint; ino: bigint },
    lockRootBase: string = resolve(this.rootReal, ".artifact-locks"),
    root?: FileHandle,
  ): Promise<LockDomainRecord> {
    const identity = suppliedIdentity ?? (await lockRoot.stat({ bigint: true }));
    assertTrustedDirectory(await lockRoot.stat(), "artifact lock root");
    let candidate = record;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.readLockDomainToken(lockRoot, lockRootBase).catch(() => undefined);
      const drift = classifyLockDomainDrift({ record: candidate, identity, token });
      if (drift.kind === "match") {
        this.lockDomain = candidate;
        return candidate;
      }
      if (drift.kind === "unsafe") throw lockDomainIntegrityError(drift.message, drift.code);
      if (!root) {
        throw lockDomainIntegrityError(
          `artifact lock root identity changed (device ${drift.from} -> ${drift.to} is a mount generation this store cannot re-stamp without its root descriptor; run \`pi-engineering doctor --repair\` for this store)`,
          "LOCK_DOMAIN_RESTAMP_CONFLICT",
        );
      }
      const rootHandle = root;
      const restamped = await restampLockDomainRecord({
        dirPath: this.paths.securePath(rootHandle.fd, this.rootReal),
        expected: candidate,
        device: identity.dev,
        syncDir: () => rootHandle.sync(),
      });
      if (restamped) {
        this.hooks.afterLockDomainRestamped?.({
          from: drift.from,
          to: drift.to,
          inode: candidate.inode,
          token: candidate.token,
          reason: "mount_generation",
        });
        this.lockDomain = restamped;
        return restamped;
      }
      // Another opener holds the authority now — it re-stamped first, or it
      // published a different domain. Re-read and judge *that* record by the same
      // rules; never assume our stamp landed.
      const durable = await this.readLockDomainRecord(rootHandle);
      if (!durable) {
        throw lockDomainIntegrityError(
          "artifact lock root identity changed (the lock domain record disappeared)",
          "LOCK_DOMAIN_RECORD_MISSING",
        );
      }
      candidate = durable;
    }
    throw lockDomainIntegrityError(
      `artifact lock root identity changed (device ${record.device} -> ${identity.dev} could not be re-stamped while another writer held the lock domain record; run \`pi-engineering doctor --repair\` for this store)`,
      "LOCK_DOMAIN_RESTAMP_CONFLICT",
    );
  }

  private async openLockRoot(root: FileHandle): Promise<FileHandle> {
    const path = `${this.paths.securePath(root.fd, this.rootReal)}/.artifact-locks`;
    const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      assertTrustedDirectory(await handle.stat(), "artifact lock root");
      await this.paths.assertPathPinned(path, handle, "artifact lock root identity changed");
      if (
        (await realpath(this.paths.securePath(handle.fd, resolve(this.rootReal, ".artifact-locks")))) !==
        resolve(this.rootReal, ".artifact-locks")
      ) {
        throw integrityError("artifact lock root identity changed");
      }
      const identity = await handle.stat({ bigint: true });
      const durable = await this.readLockDomainRecord(root);
      if (!durable) {
        throw lockDomainIntegrityError(
          "artifact lock root identity changed (the lock domain record disappeared)",
          "LOCK_DOMAIN_RECORD_MISSING",
        );
      }
      if (this.lockDomain && durable.token !== this.lockDomain.token) {
        throw lockDomainIntegrityError(
          "artifact lock root identity changed (the lock directory's domain token belongs to another store)",
          "LOCK_DOMAIN_TOKEN_MISMATCH",
        );
      }
      if (this.lockDomain && durable.inode !== this.lockDomain.inode) {
        throw lockDomainIntegrityError(
          `artifact lock root identity changed (inode ${this.lockDomain.inode} is not the lock directory at ${durable.inode}; a substituted directory is not the same store)`,
          "LOCK_ROOT_INODE_CHANGED",
        );
      }
      // Device-only drift against the in-memory stamp means another opener already
      // re-stamped the record for a new mount generation. The durable record is the
      // authority; validateLockDomain re-proves it against the live directory
      // before this store adopts it.
      this.lockDomain = await this.validateLockDomain(handle, durable, identity, undefined, root);
      this.hooks.afterLockDirectoryOpened?.();
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  private async withKeyLock<T>(category: string, id: string, operation: (root: FileHandle) => Promise<T>): Promise<T> {
    const key = this.key(category, id);
    const root = await this.openRoot();
    let lockRoot: FileHandle | undefined;
    const deadline = Date.now() + LOCK_WAIT_MS;
    let lock: ExclusiveFileLock | undefined;
    let result: T | undefined;
    let operationError: unknown;
    try {
      lockRoot = await this.openLockRoot(root);
      const lockTarget = `${this.paths.securePath(lockRoot.fd, resolve(this.rootReal, ".artifact-locks"))}/${digest(key)}`;
      while (!lock) {
        try {
          lock = await ExclusiveFileLock.acquire(lockTarget);
        } catch (error) {
          if (!/writer lock.*(?:held|recovery.*(?:claimed|blocked))/i.test(String(error)) || Date.now() >= deadline) {
            throw error;
          }
          await delay(5);
        }
      }
      await this.hooks.afterKeyLockAcquired?.(key);
      result = await operation(root);
    } catch (error) {
      operationError = error;
    }
    let releaseError: unknown;
    try {
      lock?.release();
    } catch (error) {
      releaseError = error;
    }
    await lockRoot?.close();
    await root.close();
    if (operationError && releaseError) {
      throw new AggregateError([operationError, releaseError], "artifact operation and lock release both failed");
    }
    if (operationError) throw operationError;
    if (releaseError) throw releaseError;
    return result as T;
  }

  private filePath(opened: OpenCategory, id: string, suffix: "json" | "txt" | "txn.json"): string {
    assertCanonicalSegment(id, "artifact id");
    // Every artifact file path funnels through this pin check. On Linux it is
    // free: `opened.path` already *is* the descriptor-relative projection, so
    // the derived path cannot name anything but the pinned inode. Elsewhere
    // the path is plain, so the name must still resolve to the pinned inode at
    // the moment the path is derived — otherwise a category swapped between the
    // last re-anchor and this derivation would send I/O to the substitute.
    this.paths.assertPathPinnedSync(
      opened.path,
      opened.category.fd,
      `artifact category ${opened.category_name} identity changed`,
    );
    return `${opened.path}/${id}.${suffix}`;
  }

  private async regularState(path: string, label: string): Promise<"regular" | "missing"> {
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) throw integrityError(`${label} is a symlink`);
      if (!stat.isFile()) throw integrityError(`${label} is not a regular file`);
      return "regular";
    } catch (error) {
      if (isMissing(error)) return "missing";
      throw error;
    }
  }

  private validateStoredMeta(meta: unknown, category: string, id: string): StoredArtifactMeta {
    const candidate = meta as Partial<StoredArtifactMeta> | null;
    if (
      !candidate ||
      candidate.id !== id ||
      candidate.category !== category ||
      candidate.uri !== this.uri(category, id) ||
      typeof candidate.size !== "number" ||
      !Number.isSafeInteger(candidate.size) ||
      candidate.size < 0 ||
      typeof candidate.sha256 !== "string" ||
      !DIGEST.test(candidate.sha256) ||
      typeof candidate.created_at !== "string" ||
      typeof candidate.summary !== "string"
    ) {
      throw integrityError(`artifact metadata identity, size, or digest mismatch for ${category}/${id}`);
    }
    const embeddedDigest = IMMUTABLE_ID.exec(id)?.[1]?.toLowerCase();
    if (embeddedDigest && candidate.immutable !== true) {
      throw integrityError(`immutable marker missing for reserved artifact ${category}/${id}`);
    }
    if (candidate.immutable !== undefined && candidate.immutable !== true) {
      throw integrityError(`invalid immutable marker for ${category}/${id}`);
    }
    if (embeddedDigest && embeddedDigest !== candidate.sha256) {
      throw integrityError(`immutable ID digest mismatch for ${category}/${id}`);
    }
    return candidate as StoredArtifactMeta;
  }

  private validateContent(meta: StoredArtifactMeta, content: Buffer, category: string, id: string): void {
    if (content.byteLength !== meta.size) throw integrityError(`artifact content size mismatch for ${category}/${id}`);
    if (digest(content) !== meta.sha256) throw integrityError(`artifact content digest mismatch for ${category}/${id}`);
  }

  private async readFileNoFollow(path: string, label: string): Promise<Buffer> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) throw integrityError(`${label} is not a regular file`);
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  private async readMetaFromCategory(
    opened: OpenCategory,
    category: string,
    id: string,
  ): Promise<StoredArtifactMeta | undefined> {
    await this.assertCategoryPinned(opened);
    const transactionPath = this.filePath(opened, id, "txn.json");
    if ((await this.regularState(transactionPath, `artifact transaction ${category}/${id}`)) === "regular") {
      throw integrityError(`artifact transaction is incomplete for ${category}/${id}`);
    }
    const metaPath = this.filePath(opened, id, "json");
    const contentPath = this.filePath(opened, id, "txt");
    const metaState = await this.regularState(metaPath, `artifact metadata ${category}/${id}`);
    const contentState = await this.regularState(contentPath, `artifact content ${category}/${id}`);
    if (metaState === "missing") {
      if (contentState === "regular") throw integrityError(`orphan artifact content reserves ${category}/${id}`);
      return undefined;
    }
    if (contentState === "missing") throw integrityError(`artifact content file is missing for ${category}/${id}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        (await this.readFileNoFollow(metaPath, `artifact metadata ${category}/${id}`)).toString("utf8"),
      );
    } catch (error) {
      if (String(error).includes("ARTIFACT INTEGRITY")) throw error;
      throw integrityError(`artifact metadata is corrupt for ${category}/${id}`);
    }
    return this.validateStoredMeta(parsed, category, id);
  }

  private async readDurableFromCategory(
    opened: OpenCategory,
    category: string,
    id: string,
  ): Promise<{ meta: StoredArtifactMeta; content: Buffer } | undefined> {
    const meta = await this.readMetaFromCategory(opened, category, id);
    if (!meta) return undefined;
    const content = await this.readFileNoFollow(this.filePath(opened, id, "txt"), `artifact content ${category}/${id}`);
    this.validateContent(meta, content, category, id);
    return { meta, content };
  }

  private async assertUnchangedContent(
    handle: FileHandle,
    path: string,
    signature: string,
    key: string,
  ): Promise<void> {
    const current = await handle.stat({ bigint: true });
    const named = await lstat(path, { bigint: true });
    if (
      !current.isFile() ||
      current.nlink !== 1n ||
      fileSignature(current) !== signature ||
      !named.isFile() ||
      named.nlink !== 1n ||
      fileSignature(named) !== signature
    ) {
      this.pageIndexes.delete(key);
      throw integrityError(`artifact content changed during read for ${key}`);
    }
  }

  private async pageIndex(
    handle: FileHandle,
    meta: StoredArtifactMeta,
    signature: string,
    key: string,
  ): Promise<VerifiedPageIndex> {
    const cached = this.pageIndexes.get(key);
    if (cached?.signature === signature && cached.sha256 === meta.sha256) {
      this.pageIndexes.delete(key);
      this.pageIndexes.set(key, cached);
      return cached;
    }
    this.pageIndexes.delete(key);
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(PAGE_BUFFER_BYTES);
    const checkpoints: PageCheckpoint[] = [{ byteOffset: 0, charOffset: 0 }];
    const stride = Math.max(PAGE_BUFFER_BYTES, Math.ceil(meta.size / MAX_PAGE_CHECKPOINTS));
    let byteOffset = 0;
    let charOffset = 0;
    let pending = Buffer.alloc(0);
    while (byteOffset < meta.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, meta.size - byteOffset), byteOffset);
      if (!bytesRead) throw integrityError(`artifact content size mismatch for ${key}`);
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      byteOffset += bytesRead;
      const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      const complete = completeUtf8Prefix(bytes);
      charOffset += bytes.subarray(0, complete).toString("utf8").length;
      pending = Buffer.from(bytes.subarray(complete));
      const decodedBytes = byteOffset - pending.length;
      if (decodedBytes - checkpoints[checkpoints.length - 1]!.byteOffset >= stride) {
        checkpoints.push({ byteOffset: decodedBytes, charOffset });
      }
    }
    if (hash.digest("hex") !== meta.sha256) throw integrityError(`artifact content digest mismatch for ${key}`);
    return { signature, sha256: meta.sha256, checkpoints };
  }

  private async readIndexedSlice(
    handle: FileHandle,
    index: VerifiedPageIndex,
    size: number,
    start: number,
    limit: number,
  ): Promise<string> {
    let checkpoint = index.checkpoints[0]!;
    for (const candidate of index.checkpoints) {
      if (candidate.charOffset > start) break;
      checkpoint = candidate;
    }
    let byteOffset = checkpoint.byteOffset;
    let charOffset = checkpoint.charOffset;
    let pending = Buffer.alloc(0);
    const buffer = Buffer.allocUnsafe(PAGE_BUFFER_BYTES);
    let result = "";
    while (byteOffset < size && charOffset < start + limit) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - byteOffset), byteOffset);
      if (!bytesRead) throw integrityError("artifact content size changed during ranged read");
      byteOffset += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      const complete = byteOffset === size ? bytes.length : completeUtf8Prefix(bytes);
      const decoded = bytes.subarray(0, complete).toString("utf8");
      pending = Buffer.from(bytes.subarray(complete));
      result += decoded.slice(Math.max(0, start - charOffset), Math.max(0, start + limit - charOffset));
      charOffset += decoded.length;
    }
    return result;
  }

  private async writeAtomic(opened: OpenCategory, name: string, content: string, exclusive = false): Promise<void> {
    await this.assertCategoryPinned(opened);
    const path = `${opened.path}/${name}`;
    await this.regularState(path, `artifact file ${name}`);
    const temporary = `${opened.path}/.${name}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      if (exclusive && (await this.regularState(path, `artifact file ${name}`)) !== "missing") {
        throw integrityError(`artifact collision at ${name}`);
      }
      await rename(temporary, path);
      await opened.category.sync();
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }

  private validateTransaction(value: unknown, category: string, id: string): ArtifactTransaction {
    const transaction = value as Partial<ArtifactTransaction> | null;
    if (
      !transaction ||
      transaction.version !== 1 ||
      transaction.category !== category ||
      transaction.id !== id ||
      (transaction.operation !== "put" && transaction.operation !== "delete")
    ) {
      throw integrityError(`artifact transaction identity mismatch for ${category}/${id}`);
    }
    if (transaction.operation === "put") {
      if (typeof transaction.content !== "string") {
        throw integrityError(`artifact transaction content is corrupt for ${category}/${id}`);
      }
      const meta = this.validateStoredMeta(transaction.meta, category, id);
      this.validateContent(meta, Buffer.from(transaction.content, "utf8"), category, id);
      return { ...transaction, meta } as ArtifactTransaction;
    }
    return transaction as ArtifactTransaction;
  }

  private async recoverTransaction(opened: OpenCategory, category: string, id: string): Promise<void> {
    const transactionPath = this.filePath(opened, id, "txn.json");
    if ((await this.regularState(transactionPath, `artifact transaction ${category}/${id}`)) === "missing") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        (await this.readFileNoFollow(transactionPath, `artifact transaction ${category}/${id}`)).toString("utf8"),
      );
    } catch (error) {
      if (String(error).includes("ARTIFACT INTEGRITY")) throw error;
      throw integrityError(`artifact transaction is corrupt for ${category}/${id}`);
    }
    const transaction = this.validateTransaction(parsed, category, id);
    if (transaction.operation === "put") {
      await this.writeAtomic(opened, `${id}.txt`, transaction.content);
      await this.writeAtomic(opened, `${id}.json`, JSON.stringify(transaction.meta, null, 2));
    } else {
      await unlink(this.filePath(opened, id, "txt")).catch((error) => {
        if (!isMissing(error)) throw error;
      });
      await unlink(this.filePath(opened, id, "json")).catch((error) => {
        if (!isMissing(error)) throw error;
      });
      await opened.category.sync();
      await this.hooks.afterDeleteFilesSynced?.(this.key(category, id));
    }
    await unlink(transactionPath);
    if (transaction.operation === "delete") {
      await this.hooks.afterDeleteJournalRemoved?.(this.key(category, id));
    }
    await opened.category.sync();
  }

  private async commitTransaction(opened: OpenCategory, transaction: ArtifactTransaction): Promise<void> {
    await this.writeAtomic(opened, `${transaction.id}.txn.json`, JSON.stringify(transaction), true);
    await this.hooks.afterJournalCommitted?.(this.key(transaction.category, transaction.id));
    await this.recoverTransaction(opened, transaction.category, transaction.id);
  }

  /**
   * Legacy stores (pre-digest metadata) wrote artifact metas without the
   * `sha256` field. Backfill the digest from the stored content once so the
   * strict validation below accepts genuinely intact legacy artifacts instead
   * of refusing to open the whole store. Anything actually corrupt (size or
   * digest mismatch after backfill) still fails closed.
   */
  private async backfillLegacyMeta(opened: OpenCategory, category: string, id: string): Promise<void> {
    const metaPath = this.filePath(opened, id, "json");
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        (await this.readFileNoFollow(metaPath, `artifact metadata ${category}/${id}`)).toString("utf8"),
      );
    } catch {
      return; // unreadable/corrupt: let normal validation produce the precise error
    }
    const candidate = parsed as Partial<StoredArtifactMeta> | null;
    if (!candidate || typeof candidate !== "object" || candidate.sha256 !== undefined) return;
    if (
      candidate.id !== id ||
      candidate.category !== category ||
      candidate.uri !== this.uri(category, id) ||
      typeof candidate.size !== "number" ||
      !Number.isSafeInteger(candidate.size) ||
      candidate.size < 0 ||
      typeof candidate.created_at !== "string" ||
      typeof candidate.summary !== "string"
    ) {
      return; // malformed beyond the missing digest: fail closed via normal validation
    }
    const content = await this.readFileNoFollow(this.filePath(opened, id, "txt"), `artifact content ${category}/${id}`);
    if (content.byteLength !== candidate.size) return; // real corruption: fail closed below
    const migrated: StoredArtifactMeta = { ...candidate, sha256: digest(content) } as StoredArtifactMeta;
    await this.writeAtomic(opened, `${id}.json`, JSON.stringify(migrated, null, 2));
  }

  private async scan(): Promise<void> {
    const root = await this.openRoot();
    let entries;
    try {
      entries = await readdir(this.paths.securePath(root.fd, this.rootReal), { withFileTypes: true });
    } finally {
      await root.close();
    }
    for (const entry of entries) {
      if (entry.name === ".artifact-locks") continue;
      try {
        assertCanonicalSegment(entry.name, "artifact category");
      } catch {
        continue;
      }
      if (entry.isSymbolicLink()) throw integrityError(`artifact category ${entry.name} is a symlink`);
      if (!entry.isDirectory()) continue;
      const opened = await this.openCategory(entry.name, false, "scan");
      if (!opened) continue;
      let files;
      try {
        await this.assertCategoryPinned(opened);
        files = await readdir(opened.path, { withFileTypes: true });
      } finally {
        await this.closeCategory(opened);
      }
      for (const file of files.filter((candidate) => candidate.name.endsWith(".txn.json"))) {
        const id = file.name.slice(0, -".txn.json".length);
        this.key(entry.name, id);
        await this.withKeyLock(entry.name, id, async (lockedRoot) => {
          const category = await this.openCategory(entry.name, false, "recovery", lockedRoot);
          if (!category) throw integrityError(`artifact category disappeared during recovery for ${entry.name}/${id}`);
          try {
            await this.recoverTransaction(category, entry.name, id);
          } finally {
            await category.category.close();
          }
        });
      }
      const rescanned = await this.openCategory(entry.name, false, "scan");
      if (!rescanned) continue;
      try {
        await this.assertCategoryPinned(rescanned);
        const current = await readdir(rescanned.path, { withFileTypes: true });
        const metadataIds = new Set<string>();
        for (const file of current) {
          if (!file.name.endsWith(".json") || file.name.endsWith(".txn.json")) continue;
          const id = file.name.slice(0, -".json".length);
          this.key(entry.name, id);
          if (file.isSymbolicLink()) throw integrityError(`artifact metadata ${entry.name}/${id} is a symlink`);
          await this.backfillLegacyMeta(rescanned, entry.name, id);
          const meta = await this.readMetaFromCategory(rescanned, entry.name, id);
          if (!meta) throw integrityError(`artifact metadata disappeared during replay for ${entry.name}/${id}`);
          const content = await open(this.filePath(rescanned, id, "txt"), constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            assertContentFile(await content.stat({ bigint: true }), meta.size, this.key(entry.name, id));
          } finally {
            await content.close();
          }
          metadataIds.add(id);
          const key = this.key(entry.name, id);
          this.index.set(key, publicMeta(meta));
          if (meta.immutable === true) this.immutableKeys.add(key);
        }
        for (const file of current) {
          if (!file.name.endsWith(".txt")) continue;
          const id = file.name.slice(0, -".txt".length);
          this.key(entry.name, id);
          if (file.isSymbolicLink()) throw integrityError(`artifact content ${entry.name}/${id} is a symlink`);
          if (!metadataIds.has(id)) throw integrityError(`orphan artifact content reserves ${entry.name}/${id}`);
        }
      } finally {
        await this.closeCategory(rescanned);
      }
    }
  }

  async put(category: string, id: string, content: string, summary: string): Promise<ArtifactMeta> {
    return this.withKeyLock(category, id, async (root) => {
      const opened = await this.openCategory(category, true, "write", root);
      if (!opened) throw integrityError(`artifact category ${category} was not created`);
      try {
        await this.recoverTransaction(opened, category, id);
        const durable = await this.readDurableFromCategory(opened, category, id);
        if (durable?.meta.immutable === true || this.immutableKeys.has(this.key(category, id))) {
          throw new Error(`cannot overwrite immutable checkpoint artifact ${this.uri(category, id)}`);
        }
        const meta: StoredArtifactMeta = {
          id,
          category,
          uri: this.uri(category, id),
          size: Buffer.byteLength(content, "utf8"),
          sha256: digest(content),
          created_at: new Date().toISOString(),
          summary,
        };
        await this.commitTransaction(opened, { version: 1, operation: "put", category, id, content, meta });
        const indexed = publicMeta(meta);
        this.index.set(this.key(category, id), indexed);
        return publicMeta(indexed);
      } finally {
        await opened.category.close();
      }
    });
  }

  async putImmutable(category: string, ownerId: string, content: string, summary: string): Promise<ArtifactMeta> {
    assertCanonicalSegment(ownerId, "artifact owner id");
    const contentDigest = digest(content);
    const artifactId = `${ownerId}-${contentDigest}-${randomUUID()}`;
    return this.withKeyLock(category, artifactId, async (root) => {
      const opened = await this.openCategory(category, true, "write", root);
      if (!opened) throw integrityError(`artifact category ${category} was not created`);
      try {
        await this.recoverTransaction(opened, category, artifactId);
        if (await this.readDurableFromCategory(opened, category, artifactId)) {
          throw integrityError(`immutable artifact collision at ${category}/${artifactId}`);
        }
        const meta: StoredArtifactMeta = {
          id: artifactId,
          category,
          uri: this.uri(category, artifactId),
          size: Buffer.byteLength(content, "utf8"),
          sha256: contentDigest,
          created_at: new Date().toISOString(),
          summary,
          immutable: true,
        };
        await this.commitTransaction(opened, {
          version: 1,
          operation: "put",
          category,
          id: artifactId,
          content,
          meta,
        });
        const key = this.key(category, artifactId);
        this.immutableKeys.add(key);
        const indexed = publicMeta(meta);
        this.index.set(key, indexed);
        return publicMeta(indexed);
      } finally {
        await opened.category.close();
      }
    });
  }

  async get(id: string): Promise<ArtifactMeta | undefined> {
    if (id.includes("/")) {
      const parts = id.split("/");
      if (parts.length !== 2) throw new Error("artifact key must contain exactly two canonical artifact path segments");
      const direct = this.index.get(this.key(parts[0]!, parts[1]!));
      return direct ? publicMeta(direct) : undefined;
    }
    assertCanonicalSegment(id, "artifact id");
    for (const [key, meta] of this.index) {
      if (key.endsWith(`/${id}`)) return publicMeta(meta);
    }
    return undefined;
  }

  getByUri(uri: string): ArtifactMeta | undefined {
    const parsed = this.parseUri(uri);
    const meta = this.index.get(parsed.key);
    return meta ? publicMeta(meta) : undefined;
  }

  async readContent(category: string, id: string): Promise<string | undefined> {
    this.key(category, id);
    const opened = await this.openCategory(category, false, "read");
    if (!opened) return undefined;
    try {
      const durable = await this.readDurableFromCategory(opened, category, id);
      return durable?.content.toString("utf8");
    } finally {
      await this.closeCategory(opened);
    }
  }

  async readContentByUri(uri: string): Promise<string | undefined> {
    const parsed = this.parseUri(uri);
    return this.readContent(parsed.category, parsed.id);
  }

  async readSlice(
    category: string,
    id: string,
    offset = 0,
    maxChars = 12000,
  ): Promise<{ content: string; nextOffset: number } | undefined> {
    const key = this.key(category, id);
    const opened = await this.openCategory(category, false, "read");
    if (!opened) return undefined;
    try {
      const meta = await this.readMetaFromCategory(opened, category, id);
      if (!meta) return undefined;
      const path = this.filePath(opened, id, "txt");
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat({ bigint: true });
        assertContentFile(stat, meta.size, key);
        const signature = fileSignature(stat);
        const index = await this.pageIndex(handle, meta, signature, key);
        await this.assertUnchangedContent(handle, path, signature, key);
        const start = Math.max(0, Math.trunc(offset) || 0);
        const slice = await this.readIndexedSlice(
          handle,
          index,
          meta.size,
          start,
          Math.max(1, Math.trunc(maxChars) || 1),
        );
        await this.assertUnchangedContent(handle, path, signature, key);
        this.pageIndexes.delete(key);
        this.pageIndexes.set(key, index);
        while (this.pageIndexes.size > MAX_PAGE_INDEXES) this.pageIndexes.delete(this.pageIndexes.keys().next().value!);
        return { content: slice, nextOffset: start + slice.length };
      } finally {
        await handle.close();
      }
    } finally {
      await this.closeCategory(opened);
    }
  }

  async readSliceByUri(
    uri: string,
    offset = 0,
    maxChars = 12000,
  ): Promise<{ content: string; nextOffset: number } | undefined> {
    const parsed = this.parseUri(uri);
    return this.readSlice(parsed.category, parsed.id, offset, maxChars);
  }

  private openSyncCategory(
    category: string,
    operation: ArtifactOperation,
  ): { rootFd: number; categoryFd: number; path: string } {
    assertCanonicalSegment(category, "artifact category");
    const rootFd = openSync(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      assertTrustedDirectory(fstatSync(rootFd), "artifact root");
      this.paths.assertPathPinnedSync(this.root, rootFd, "artifact root identity changed");
      if (realpathSync(this.paths.securePath(rootFd, this.root)) !== this.rootReal)
        throw integrityError("artifact root identity changed");
      const categoryPath = `${this.paths.securePath(rootFd, this.rootReal)}/${category}`;
      const categoryFd = openSync(categoryPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        assertTrustedDirectory(fstatSync(categoryFd), `artifact category ${category}`);
        this.paths.assertPathPinnedSync(categoryPath, categoryFd, `artifact category ${category} identity changed`);
        if (
          realpathSync(this.paths.securePath(categoryFd, resolve(this.rootReal, category))) !==
          resolve(this.rootReal, category)
        ) {
          throw integrityError(`artifact category ${category} identity changed`);
        }
        this.hooks.afterCategoryOpened?.(operation, category);
        return { rootFd, categoryFd, path: this.paths.securePath(categoryFd, resolve(this.rootReal, category)) };
      } catch (error) {
        closeSync(categoryFd);
        throw error;
      }
    } catch (error) {
      closeSync(rootFd);
      throw error;
    }
  }

  verifyAndDispatch<T>(refs: readonly string[], hashes: readonly string[], dispatch: () => T): T {
    if (refs.length !== hashes.length) throw integrityError("artifact references and hashes are not aligned");
    for (const [index, ref] of refs.entries()) {
      const { category, id } = this.parseUri(ref);
      const opened = this.openSyncCategory(category, "verify");
      // Re-anchor after the hook: the verify body is fully synchronous, so one
      // identity check pins every file access that follows.
      this.paths.assertPathPinnedSync(opened.path, opened.categoryFd, `artifact category ${category} identity changed`);
      try {
        try {
          const transactionFd = openSync(`${opened.path}/${id}.txn.json`, constants.O_RDONLY | constants.O_NOFOLLOW);
          closeSync(transactionFd);
          throw integrityError(`artifact transaction is incomplete for ${category}/${id}`);
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
        const metaFd = openSync(`${opened.path}/${id}.json`, constants.O_RDONLY | constants.O_NOFOLLOW);
        let meta: StoredArtifactMeta;
        try {
          if (!fstatSync(metaFd).isFile()) throw integrityError(`artifact metadata ${category}/${id} is unsafe`);
          let parsed: unknown;
          try {
            parsed = JSON.parse(readFileSync(metaFd, "utf8"));
          } catch {
            throw integrityError(`artifact metadata is corrupt for ${category}/${id}`);
          }
          meta = this.validateStoredMeta(parsed, category, id);
          const embeddedDigest = IMMUTABLE_ID.exec(id)?.[1]?.toLowerCase();
          if (meta.immutable !== true || !embeddedDigest || embeddedDigest !== meta.sha256) {
            throw integrityError(`dispatch artifact ${category}/${id} is not immutable or digest-bound`);
          }
        } finally {
          closeSync(metaFd);
        }
        const contentFd = openSync(`${opened.path}/${id}.txt`, constants.O_RDONLY | constants.O_NOFOLLOW);
        let content: Buffer;
        try {
          if (!fstatSync(contentFd).isFile()) throw integrityError(`artifact content ${category}/${id} is unsafe`);
          content = readFileSync(contentFd);
        } finally {
          closeSync(contentFd);
        }
        this.validateContent(meta, content, category, id);
        if (`sha256:${digest(content)}` !== hashes[index]) {
          throw integrityError(`artifact content hash mismatch for ${ref}`);
        }
      } finally {
        closeSync(opened.categoryFd);
        closeSync(opened.rootFd);
      }
    }
    return dispatch();
  }

  async delete(uri: string): Promise<void> {
    const parsed = this.parseUri(uri);
    await this.withKeyLock(parsed.category, parsed.id, async (root) => {
      const opened = await this.openCategory(parsed.category, false, "delete", root);
      if (!opened) return;
      try {
        await this.recoverTransaction(opened, parsed.category, parsed.id);
        const durable = await this.readDurableFromCategory(opened, parsed.category, parsed.id);
        if (!durable) return;
        if (durable.meta.immutable === true || this.immutableKeys.has(parsed.key)) {
          throw new Error(`cannot delete immutable checkpoint artifact ${uri}`);
        }
        await this.commitTransaction(opened, {
          version: 1,
          operation: "delete",
          category: parsed.category,
          id: parsed.id,
        });
        this.index.delete(parsed.key);
      } finally {
        await opened.category.close();
      }
    });
  }

  list(category?: string): ArtifactMeta[] {
    if (category) assertCanonicalSegment(category, "artifact category");
    let metas = [...this.index.values()];
    if (category) metas = metas.filter((meta) => meta.category === category);
    return metas.sort((a, b) => a.created_at.localeCompare(b.created_at)).map((meta) => publicMeta(meta));
  }

  get rootDir(): string {
    return this.root;
  }
}
