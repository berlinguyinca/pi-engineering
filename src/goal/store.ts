/**
 * Durable goal state: `<repoRoot>/.pi-eng/goals/<session-id>.json`, one goal
 * per session, replaced atomically and outside the transcript (INV-001).
 *
 * A goal has one owner, the Pi process that may continue it. The claim is taken
 * under a file lock, so two processes on one session cannot both hold it.
 *
 * The file lies in the workspace, where the model can write, and its checks are
 * run as shell commands. So each record carries a seal made with a key kept
 * outside the workspace. A record whose seal does not match is paused until the
 * operator resumes it. That notices an edit; it cannot stop a process that reads
 * the key.
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { readBootId, readProcessStartTime, startTimesMatch } from "../platform/processIncarnation.ts";
import { atomicWriteFile, withFileLock } from "../runtime/herdr/portableLock.ts";
import type { GoalRecord } from "./types.ts";

export type LoadedGoal = { kind: "none" } | { kind: "ok"; record: GoalRecord } | { kind: "unreadable"; error: string };

export type ClaimResult =
  | { kind: "none" }
  | { kind: "owned"; record: GoalRecord }
  /** Another process holds it. `takeover` is true when that process cannot be shown to be alive. */
  | { kind: "elsewhere"; record: GoalRecord; takeover: boolean }
  | { kind: "unreadable"; error: string };

interface Instance {
  host: string;
  boot: string | null;
  pid: number;
  start: string | null;
  id: string;
}

const SLOT = Symbol.for("pi-engineering.goal-instance.v1");

/** This process's identity. It is kept on `globalThis`, so a hot-reloaded generation is the same owner. */
export function goalInstance(): string {
  const slots = globalThis as unknown as Record<symbol, string | undefined>;
  const known = slots[SLOT];
  if (known) return known;
  const started = readProcessStartTime(process.pid);
  const own = JSON.stringify({
    host: hostname(),
    boot: readBootId(),
    pid: process.pid,
    start: started.state === "present" ? started.value : null,
    id: randomUUID(),
  } satisfies Instance);
  slots[SLOT] = own;
  return own;
}

/** Whether the process behind an owner string still runs; "unknown" when this host cannot tell. */
export function ownerLiveness(owner: string): "alive" | "dead" | "unknown" {
  if (owner === "") return "dead";
  let value: Instance;
  try {
    value = JSON.parse(owner) as Instance;
  } catch {
    return "unknown";
  }
  if (value === null || typeof value !== "object" || !Number.isInteger(value.pid) || value.pid <= 0) return "unknown";
  if (value.host !== hostname()) return "unknown";
  if (value.boot && value.boot !== readBootId()) return "dead";
  const now = readProcessStartTime(value.pid);
  if (now.state === "missing") return "dead";
  if (now.state !== "present" || !value.start) return "unknown";
  // A recycled pid belongs to a process that started at another time.
  return startTimesMatch(value.start, now.value) ? "alive" : "dead";
}

const KEY_SLOT = Symbol.for("pi-engineering.goal-seal-key.v1");

/** The seal key in `dir`, created on first use. Without a usable file the key lasts as long as this process. */
export async function goalSealKey(dir: string): Promise<string> {
  const file = join(dir, "goal-seal.key");
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(file, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    const key = (await readFile(file, "utf8")).trim();
    if (key.length >= 64) return key;
  } catch {
    // Fall through: a goal then has to be confirmed after a restart.
  }
  const slots = globalThis as unknown as Record<symbol, string | undefined>;
  slots[KEY_SLOT] ??= randomBytes(32).toString("hex");
  return slots[KEY_SLOT];
}

function sealOf(record: GoalRecord, key: string): string {
  const { seal: _seal, ...rest } = record;
  return createHmac("sha256", key).update(JSON.stringify(rest)).digest("hex");
}

const isLive = (record: GoalRecord): boolean => record.state === "active" || record.state === "paused";

const isCount = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isOptional = (v: unknown, test: (v: unknown) => boolean): boolean => v === undefined || test(v);
const isString = (v: unknown): boolean => typeof v === "string";
const STATES = ["active", "paused", "met", "impossible", "cleared"];

/** Parse a goal file, rejecting anything this version cannot act on safely. */
export function parseGoalRecord(text: string, sessionId: string): LoadedGoal {
  const bad = (error: string): LoadedGoal => ({ kind: "unreadable", error });
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return bad("it is not valid JSON");
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return bad("it is not a goal record");
  if (raw.schema_version !== 1) return bad(`schema version ${String(raw.schema_version)} is not supported`);
  if (raw.session_id !== sessionId) return bad("it belongs to another session");
  const valid =
    isString(raw.goal_id) &&
    isString(raw.condition) &&
    isString(raw.owner_instance) &&
    isString(raw.seal) &&
    isString(raw.created_at) &&
    isString(raw.updated_at) &&
    STATES.includes(raw.state as string) &&
    Array.isArray(raw.checks) &&
    raw.checks.every(isString) &&
    Array.isArray(raw.last_checks) &&
    raw.last_checks.every(
      (c: Record<string, unknown> | null) =>
        c !== null &&
        typeof c === "object" &&
        isString(c.command) &&
        typeof c.exit_code === "number" &&
        isString(c.artifact_uri),
    ) &&
    isCount(raw.turns) &&
    isCount(raw.no_progress_turns) &&
    isCount(raw.evaluator_errors) &&
    (raw.tokens === null || isCount(raw.tokens)) &&
    isOptional(raw.max_turns, isCount) &&
    isOptional(raw.max_tokens, isCount) &&
    isOptional(raw.pause_reason, isString) &&
    isOptional(raw.proof, isString) &&
    isOptional(raw.progress_key, isString) &&
    isOptional(raw.last_reason, isString);
  return valid ? { kind: "ok", record: raw as unknown as GoalRecord } : bad("a field is missing or has the wrong type");
}

export interface GoalStoreOptions {
  instance?: string;
  /** Seal key; see goalSealKey. */
  key?: string;
  liveness?: typeof ownerLiveness;
  now?: () => Date;
}

export class GoalStore {
  readonly path: string;
  readonly instance: string;
  private readonly dir: string;
  private readonly sessionId: string;
  private readonly liveness: typeof ownerLiveness;
  private readonly now: () => Date;
  private readonly key: string;

  constructor(repoRoot: string, sessionId: string, opts: GoalStoreOptions = {}) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) throw new Error("the session id cannot name a goal file");
    this.dir = join(repoRoot, ".pi-eng", "goals");
    this.path = join(this.dir, `${sessionId}.json`);
    this.sessionId = sessionId;
    this.instance = opts.instance ?? goalInstance();
    this.liveness = opts.liveness ?? ownerLiveness;
    this.key = opts.key ?? "";
    this.now = opts.now ?? (() => new Date());
  }

  async load(): Promise<LoadedGoal> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
      return { kind: "unreadable", error: (error as Error).message };
    }
    return parseGoalRecord(text, this.sessionId);
  }

  /** Become the owner of the stored goal, unless another process may still be running it. */
  async claim(opts: { takeover?: boolean } = {}): Promise<ClaimResult> {
    // Without a goal there is nothing to lock, and no directory to create.
    const first = await this.load();
    if (first.kind !== "ok") return first;
    return this.locked(async () => {
      const loaded = await this.load();
      if (loaded.kind !== "ok") return loaded;
      const intact = this.isIntact(loaded.record);
      // Nobody runs a finished goal; it is only shown.
      if (intact && !isLive(loaded.record)) return { kind: "owned", record: loaded.record };
      const elsewhere = this.otherOwner(loaded.record, opts.takeover === true);
      if (elsewhere) return elsewhere;
      if (!intact) {
        const { proof: _proof, ...rest } = loaded.record;
        const held = { ...rest, state: "paused", pause_reason: "changed_outside" } as const;
        return { kind: "owned", record: await this.write({ ...held, owner_instance: this.instance }, false) };
      }
      if (loaded.record.owner_instance === this.instance) return { kind: "owned", record: loaded.record };
      return { kind: "owned", record: await this.write({ ...loaded.record, owner_instance: this.instance }) };
    });
  }

  /** Store a new goal in place of the old one, unless another process may be running that. */
  async create(record: GoalRecord, opts: { takeover?: boolean } = {}): Promise<ClaimResult> {
    return this.locked(async () => {
      const loaded = await this.load();
      if (loaded.kind === "unreadable") return loaded;
      if (loaded.kind === "ok") {
        const elsewhere = isLive(loaded.record) ? this.otherOwner(loaded.record, opts.takeover === true) : undefined;
        if (elsewhere) return elsewhere;
      }
      return { kind: "owned", record: await this.write({ ...record, owner_instance: this.instance }) };
    });
  }

  /**
   * Save progress on a goal this process owns. Returns undefined, and writes
   * nothing, when the file now holds another goal or another owner.
   */
  async save(record: GoalRecord): Promise<GoalRecord | undefined> {
    return this.locked(async () => {
      const loaded = await this.load();
      if (loaded.kind !== "ok") return undefined;
      if (loaded.record.goal_id !== record.goal_id || loaded.record.owner_instance !== this.instance) return undefined;
      return this.write({ ...record, owner_instance: this.instance });
    });
  }

  /** Give the goal up, so another process can continue this session at once. */
  async release(): Promise<void> {
    const first = await this.load();
    if (first.kind !== "ok" || first.record.owner_instance !== this.instance) return;
    await this.locked(async () => {
      const loaded = await this.load();
      if (loaded.kind !== "ok" || loaded.record.owner_instance !== this.instance) return;
      await this.write({ ...loaded.record, owner_instance: "" }, this.isIntact(loaded.record));
    });
  }

  private otherOwner(record: GoalRecord, takeover: boolean): ClaimResult | undefined {
    if (record.owner_instance === "" || record.owner_instance === this.instance) return undefined;
    const liveness = this.liveness(record.owner_instance);
    if (liveness === "dead" || (liveness === "unknown" && takeover)) return undefined;
    return { kind: "elsewhere", record, takeover: liveness === "unknown" };
  }

  private isIntact(record: GoalRecord): boolean {
    return record.seal === sealOf(record, this.key);
  }

  /** `seal: false` keeps the seal that did not match, so an edited record stays recognisable. */
  private async write(record: GoalRecord, seal = true): Promise<GoalRecord> {
    const next = { ...record, updated_at: this.now().toISOString() };
    if (seal) next.seal = sealOf(next, this.key);
    await atomicWriteFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }

  private async locked<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    // The runtime ignores its state directory when it opens; a goal may be set before that.
    await writeFile(join(this.dir, "..", ".gitignore"), "*\n", { flag: "wx" }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    return withFileLock(`${this.path}.lock`, fn);
  }
}
