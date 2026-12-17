/** Same-user, same-host status channel for one live PI process instance. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { type Server, type Socket, createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ACTIVE_HANDOFF,
  ASK_DEFAULT_TIMEOUT_MS,
  ASK_MAX_TEXT_BYTES,
  ASK_MAX_TIMEOUT_MS,
  type ContextStatus,
  type HandoffState,
  type HandoffSuccessor,
} from "../handoff/herdrHandoff.ts";
import { redactSecrets } from "../platform/redact.ts";
import { usableRuntimeDir } from "../platform/runtimeDir.ts";
import {
  MaintenanceOperations,
  type MaintenanceOutcome,
  type MaintenanceReceipt,
  type MaintenanceRequest,
  type RuntimeDescription,
  maintenanceStateRoot,
  parseMaintenanceRequest,
} from "./maintenance.ts";

const VERSION = 1;
const MAX_REQUEST_BYTES = 8192;
/** An `ask` carries up to ASK_MAX_TEXT_BYTES of text, which JSON escaping can double. */
const MAX_ASK_REQUEST_BYTES = ASK_MAX_TEXT_BYTES * 3 + 1024;
const ASK_RESULT_CACHE = 64;
/**
 * Client-side cap on one reply. A `status` reply carries one brief per owned mission, so it grows
 * with the session; 8 MiB is far above any observed reply (>64 KiB broke live sessions) yet still
 * bounds a hostile or runaway peer. New servers also truncate (see MAX_STATUS_MISSIONS).
 */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_STATUS_MISSIONS = 20;
const MAX_STATUS_TASKS = 40;
const DEFAULT_CLIENT_TIMEOUT_MS = 15000;
const NOTE_BYTES = 1024;
const HEARTBEAT_MS = 10000;
const SOCKET_TIMEOUT_MS = 2000;

export interface SessionDescriptor {
  version: 1;
  instanceId: string;
  sessionId: string;
  cwd: string;
  pid: number;
  startedAt: string;
  heartbeatAt: string;
  socketPath: string;
}

export interface MissionBrief {
  id: string;
  status: string;
  health: string | null;
  lastHeartbeatAt: string | null;
  lastMeaningfulProgressAt: string | null;
  tasks: Array<{ id: string; status: string }>;
  lastError: string | null;
  revision?: number;
  resumptionGeneration?: number;
  operatorPaused?: boolean;
  resumeEligible?: boolean;
  namedWait?: { action: string; nextActionAt: string | null; deadline: string | null };
}

export interface SessionStatus {
  instanceId: string;
  sessionId: string;
  cwd: string;
  pid: number;
  respondedAt: string;
  processHeartbeatAt: string;
  currentTool: string | null;
  toolStartedAt: string | null;
  lastToolProgressAt: string | null;
  lastToolProgress: string | null;
  snapshotAt: string | null;
  missionSource: "runtime" | "repo_snapshot" | "none";
  missionIds: string[];
  missions: MissionBrief[];
  nonce?: string;
  delivered?: boolean;
  runtime?: RuntimeDescription;
  maintenance?: MaintenanceReceipt;
  context?: ContextStatus;
  handoff?: HandoffState;
}

export type ControlRequest =
  | { version: 1; op: "ping"; nonce: string }
  | { version: 1; op: "status" }
  | { version: 1; op: "maintenance"; request: MaintenanceRequest }
  | { version: 1; op: "note"; messageId: string; text: string }
  | { version: 1; op: "ask"; messageId: string; text: string; timeoutMs?: number }
  | {
      version: 1;
      op: "handoff";
      messageId: string;
      state: "handed_off" | "active";
      successor?: HandoffSuccessor;
    };
export type ControlReply =
  | { version: 1; ok: true; data: SessionStatus; answer?: string }
  | { version: 1; ok: false; error: string };
export interface SessionQueryResult {
  descriptor: SessionDescriptor;
  reachable: boolean;
  reply?: ControlReply;
  error?: string;
}

export interface StartSessionControlOptions {
  rootDir?: string;
  cwd: string;
  sessionId: string;
  onNote?: (text: string) => void | Promise<void>;
  getMissions?: (missionIds: readonly string[]) => Promise<MissionBrief[] | null>;
  getOwnedMissions?: () => Promise<MissionBrief[]>;
  getRuntime?: () => RuntimeDescription | undefined | Promise<RuntimeDescription | undefined>;
  maintenanceRoot?: string;
  onMaintenance?: (request: MaintenanceRequest) => Promise<MaintenanceOutcome>;
  /** Context usage for `status.context` (herdr handoff). */
  getContext?: () => ContextStatus | undefined | Promise<ContextStatus | undefined>;
  /** The `ask` op: idle check plus the turn runner; rejects Error("timeout") on timeout. */
  ask?: { isIdle: () => boolean; run: (text: string, timeoutMs: number) => Promise<string> };
  /** Called when a `handoff` op changes the mode. */
  onHandoff?: (state: HandoffState) => void;
}

function temporaryControlRoot(base: string): string {
  return join(base, `pi-engineering-${process.getuid?.() ?? "user"}`);
}

export function sessionControlRoot(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.PI_ENGINEERING_CONTROL_DIR) return resolve(env.PI_ENGINEERING_CONTROL_DIR);
  // Darwin GUI TMPDIR paths can exceed sockaddr_un before the UUID is appended.
  // A stable same-user root also makes GUI sessions discoverable from SSH.
  if (platform === "darwin") return temporaryControlRoot("/tmp");
  return env.XDG_RUNTIME_DIR
    ? join(env.XDG_RUNTIME_DIR, "pi-engineering")
    : temporaryControlRoot(env.TMPDIR || tmpdir());
}

function defaultDiscoveryRoots(): string[] {
  if (process.env.PI_ENGINEERING_CONTROL_DIR) return [sessionControlRoot()];
  const roots = [sessionControlRoot(), temporaryControlRoot(tmpdir())];
  if (process.env.XDG_RUNTIME_DIR) roots.push(join(process.env.XDG_RUNTIME_DIR, "pi-engineering"));
  if (process.platform === "darwin") {
    try {
      // SSH may have no TMPDIR while older GUI instances use Darwin's per-user directory.
      const legacyTemp = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (legacyTemp.startsWith("/") && !/[\0\r\n]/.test(legacyTemp)) roots.push(temporaryControlRoot(legacyTemp));
    } catch {
      /* Missing legacy discovery must not hide the current control root. */
    }
  }
  return [...new Set(roots)];
}

/**
 * The Unix socket path limit. `sun_path` is 104 bytes including the terminator on the
 * platforms Pi runs on; the margin is for a filesystem that expands the path (macOS
 * resolves `/tmp` through a symlink, and a future limit change should not be a surprise).
 */
export const SOCKET_PATH_LIMIT = 100;

/** Thrown when no socket path can fit. Names the limit, the length, and what to change. */
export class ControlSocketLimitError extends Error {
  constructor(socketPath: string, rootDir: string) {
    super(
      [
        `control socket path is ${Buffer.byteLength(socketPath)} bytes, over the ${SOCKET_PATH_LIMIT}-byte Unix socket limit (the kernel's sun_path is 104 bytes including the terminator): ${socketPath}`,
        `Shorten the control root — currently ${rootDir} — by setting PI_ENGINEERING_CONTROL_DIR (or PI_ENGINEERING_STATE_DIR, which it is derived from) to a shorter path.`,
      ].join("\n"),
    );
    this.name = "ControlSocketLimitError";
  }
}

/**
 * A short directory to hang the socket off when the state dir is too deep.
 *
 * `os.tmpdir()` is useless for this: on macOS it *is* the long per-user temp dir that
 * makes the path overflow. `$XDG_RUNTIME_DIR` is the right home where it exists (Linux:
 * /run/user/uid, already per-user and per-boot); otherwise `/tmp`, which is short on
 * every supported platform. The directory Pi creates inside it is 0700 and the socket
 * 0600, so "short" does not mean "shared".
 */
export function shortSocketRoot(): string {
  // Capped so that the directory name below still fits: 30 + 23 + 41 is inside the limit,
  // and anything longer is not a runtime dir worth trusting with the socket anyway.
  // `usableRuntimeDir` is the part that shape-checking alone is not: a scheduler host can
  // export XDG_RUNTIME_DIR=/run/user/<uid> without the directory existing, and the mkdir of
  // the hashed directory below then fails ENOENT — the control socket could never start, on
  // exactly the host class this fallback exists to survive.
  return usableRuntimeDir(process.env, 30) ?? "/tmp";
}

/**
 * Where the control socket for one session instance lives.
 *
 * Normally inside the state dir. When that would not fit `sun_path` — a deep
 * `PI_ENGINEERING_STATE_DIR`, and every macOS test state dir — the socket moves to a
 * short directory named after a hash of the state dir, with `hash-` in the name so a
 * reader of `lsof` knows why it is there and not under the state dir. The descriptor is
 * still discovered by reading the state dir (a regular file has no length limit), and
 * discovery re-derives this path rather than trusting the descriptor, so a descriptor
 * cannot point a client at somebody else's socket.
 */
export function controlSocketPath(rootDir: string, instanceId: string): string {
  const natural = join(rootDir, `${instanceId}.sock`);
  if (Buffer.byteLength(natural) <= SOCKET_PATH_LIMIT) return natural;
  const hash = createHash("sha256").update(resolve(rootDir)).digest("hex").slice(0, 12);
  const short = join(shortSocketRoot(), `pi-sc-hash-${hash}`, `${instanceId}.sock`);
  if (Buffer.byteLength(short) > SOCKET_PATH_LIMIT) throw new ControlSocketLimitError(short, rootDir);
  return short;
}

async function privateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await verifyPrivateDirectory(path);
}

async function verifyPrivateDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error("control directory must be a real directory, not a symlink");
  if ((info.mode & 0o777) !== 0o700) throw new Error("control directory must have mode 0700");
  if (process.getuid && info.uid !== process.getuid())
    throw new Error("control directory owner differs from this user");
}

async function writeDescriptor(path: string, value: SessionDescriptor): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function missionBriefs(cwd: string): Promise<{ snapshotAt: string | null; missions: MissionBrief[] }> {
  try {
    const path = join(cwd, ".pi-eng", "orchestration-snapshot.json");
    const file = await stat(path);
    if (file.size > 4 * 1024 * 1024) return { snapshotAt: null, missions: [] };
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const missions = Array.isArray(raw.missions) ? raw.missions.slice(-20) : [];
    return {
      snapshotAt: typeof raw.generatedAt === "string" ? raw.generatedAt : null,
      missions: missions
        .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
        .map((m) => {
          const observability =
            m.observability && typeof m.observability === "object" ? (m.observability as Record<string, unknown>) : {};
          const tasks = Array.isArray(m.tasks) ? m.tasks.slice(-40) : [];
          const errors = Array.isArray(observability.errors) ? observability.errors : [];
          const latest = errors.at(-1);
          const summary = latest && typeof latest === "object" ? (latest as Record<string, unknown>).example : null;
          return {
            id: String(m.id ?? ""),
            status: String(m.status ?? "unknown"),
            health: typeof observability.health === "string" ? observability.health : null,
            lastHeartbeatAt: typeof observability.lastHeartbeatAt === "string" ? observability.lastHeartbeatAt : null,
            lastMeaningfulProgressAt:
              typeof observability.lastMeaningfulProgressAt === "string"
                ? observability.lastMeaningfulProgressAt
                : null,
            tasks: tasks
              .filter((t): t is Record<string, unknown> => !!t && typeof t === "object")
              .map((t) => ({ id: String(t.id ?? ""), status: String(t.status ?? "unknown") })),
            lastError: typeof summary === "string" ? redactSecrets(summary).slice(0, 200) : null,
          };
        }),
    };
  } catch {
    return { snapshotAt: null, missions: [] };
  }
}

function failure(error: string): ControlReply {
  return { version: VERSION, ok: false, error };
}

function hasUnsafeTerminalControl(text: string): boolean {
  return [...text].some((character) => {
    const code = character.charCodeAt(0);
    return (code < 32 && code !== 9 && code !== 10) || code === 127;
  });
}

export class SessionControlServer {
  readonly instanceId: string;
  readonly descriptorPath: string;
  readonly socketPath: string;
  readonly descriptor: SessionDescriptor;
  private readonly stateRoot: string;
  private readonly server: Server;
  private readonly onNote?: (text: string) => void | Promise<void>;
  private readonly getMissions?: (missionIds: readonly string[]) => Promise<MissionBrief[] | null>;
  private readonly noteIds = new Set<string>();
  private readonly sockets = new Set<Socket>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private update: Promise<void> = Promise.resolve();
  private closed = false;
  private currentTool: string | null = null;
  private toolStartedAt: string | null = null;
  private lastToolProgressAt: string | null = null;
  private lastToolProgress: string | null = null;
  private readonly activeTools = new Map<string, { name: string; startedAt: string }>();
  private readonly recentMissionIds: string[] = [];
  private maintenance?: MaintenanceOperations;
  private getOwnedMissions?: () => Promise<MissionBrief[]>;
  private getRuntime?: () => RuntimeDescription | undefined | Promise<RuntimeDescription | undefined>;
  private getContext?: StartSessionControlOptions["getContext"];
  private askOptions?: StartSessionControlOptions["ask"];
  private onHandoff?: (state: HandoffState) => void;
  /** Current handoff mode; read by the extension's tool-result guidance. */
  handoff: HandoffState = ACTIVE_HANDOFF;
  private askActive = false;
  private readonly asks = new Map<string, Promise<ControlReply>>();

  private constructor(
    rootDir: string,
    cwd: string,
    sessionId: string,
    server: Server,
    onNote?: (text: string) => void | Promise<void>,
    getMissions?: (missionIds: readonly string[]) => Promise<MissionBrief[] | null>,
  ) {
    this.instanceId = randomUUID();
    this.stateRoot = rootDir;
    this.descriptorPath = join(rootDir, `${this.instanceId}.json`);
    this.socketPath = controlSocketPath(rootDir, this.instanceId);
    this.server = server;
    this.onNote = onNote;
    this.getMissions = getMissions;
    const now = new Date().toISOString();
    this.descriptor = {
      version: VERSION,
      instanceId: this.instanceId,
      sessionId,
      cwd,
      pid: process.pid,
      startedAt: now,
      heartbeatAt: now,
      socketPath: this.socketPath,
    };
  }

  static async start(options: StartSessionControlOptions & { rootDir: string }): Promise<SessionControlServer> {
    await privateDirectory(options.rootDir);
    const server = createServer();
    const control = new SessionControlServer(
      options.rootDir,
      options.cwd,
      options.sessionId,
      server,
      options.onNote,
      options.getMissions,
    );
    control.getOwnedMissions = options.getOwnedMissions;
    control.getRuntime = options.getRuntime;
    control.getContext = options.getContext;
    control.askOptions = options.ask;
    control.onHandoff = options.onHandoff;
    if (options.onMaintenance)
      control.maintenance = new MaintenanceOperations(
        options.maintenanceRoot ?? maintenanceStateRoot(),
        options.sessionId,
        async (request) =>
          control.closed
            ? {
                status: "skipped",
                result: {
                  status: "skipped",
                  code: "STALE_SESSION_INSTANCE",
                  reason: "session retired before command execution",
                },
              }
            : options.onMaintenance!(request),
      );
    // The socket may live outside the state dir (see controlSocketPath); that directory
    // is created to the same private standard, and a pre-existing one with other
    // permissions or another owner is refused rather than used.
    const socketDir = dirname(control.socketPath);
    if (socketDir !== options.rootDir) await privateDirectory(socketDir);
    server.on("connection", (socket) => control.handle(socket));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(control.socketPath, () => {
          server.off("error", reject);
          resolve();
        });
      });
      await chmod(control.socketPath, 0o600);
      await writeDescriptor(control.descriptorPath, control.descriptor);
      control.timer = setInterval(() => {
        if (control.closed) return;
        control.descriptor.heartbeatAt = new Date().toISOString();
        control.update = control.update
          .then(() => writeDescriptor(control.descriptorPath, control.descriptor))
          .catch(() => {});
      }, HEARTBEAT_MS);
      control.timer.unref();
      server.unref();
      return control;
    } catch (error) {
      if (server.listening) server.close();
      await unlink(control.socketPath).catch(() => {});
      throw error;
    }
  }

  toolStarted(name: string, id = name): void {
    const startedAt = new Date().toISOString();
    this.activeTools.set(id, { name: name.slice(0, 80), startedAt });
    this.currentTool = name.slice(0, 80);
    this.toolStartedAt = startedAt;
    this.lastToolProgressAt = this.toolStartedAt;
    this.lastToolProgress = null;
  }

  toolUpdated(name: string, summary?: string, id = name): void {
    if (this.activeTools.get(id)?.name !== name) return;
    this.lastToolProgressAt = new Date().toISOString();
    if (summary) {
      this.lastToolProgress = redactSecrets(summary).slice(0, 200);
      if (name === "mission") this.missionProgress(summary);
    }
  }

  missionProgress(line: string): void {
    const missionId = /\[mission (MSN-[A-Za-z0-9_-]+)\]/.exec(line)?.[1];
    if (!missionId || this.recentMissionIds.includes(missionId)) return;
    this.recentMissionIds.push(missionId);
    if (this.recentMissionIds.length > 5) this.recentMissionIds.shift();
  }

  toolEnded(name: string, id = name): void {
    if (this.activeTools.get(id)?.name !== name) return;
    this.activeTools.delete(id);
    const current = [...this.activeTools.values()].at(-1);
    this.currentTool = current?.name ?? null;
    this.toolStartedAt = current?.startedAt ?? null;
    this.lastToolProgressAt = new Date().toISOString();
  }

  private async status(includeMissions = true): Promise<SessionStatus> {
    const runtimeDescription = await this.getRuntime?.();
    const context = await Promise.resolve(this.getContext?.()).catch(() => undefined);
    let snapshotAt: string | null = null;
    let missions: MissionBrief[] = [];
    let missionSource: SessionStatus["missionSource"] = "none";
    if (includeMissions && this.getOwnedMissions) {
      missions = await this.getOwnedMissions();
      missionSource = "runtime";
    } else if (includeMissions && this.recentMissionIds.length) {
      const runtime = await this.getMissions?.([...this.recentMissionIds]).catch(() => null);
      if (runtime) {
        missions = runtime;
        missionSource = "runtime";
      } else {
        const snapshot = await missionBriefs(this.descriptor.cwd);
        snapshotAt = snapshot.snapshotAt;
        missions = snapshot.missions;
        missionSource = snapshotAt ? "repo_snapshot" : "none";
      }
    }
    return {
      instanceId: this.instanceId,
      sessionId: this.descriptor.sessionId,
      cwd: this.descriptor.cwd,
      pid: process.pid,
      respondedAt: new Date().toISOString(),
      processHeartbeatAt: this.descriptor.heartbeatAt,
      currentTool: this.currentTool,
      toolStartedAt: this.toolStartedAt,
      lastToolProgressAt: this.lastToolProgressAt,
      lastToolProgress: this.lastToolProgress,
      snapshotAt,
      missionSource,
      missionIds: this.getOwnedMissions ? missions.map((mission) => mission.id) : [...this.recentMissionIds],
      missions: this.getOwnedMissions
        ? missions.slice(-MAX_STATUS_MISSIONS).map((m) => ({ ...m, tasks: m.tasks.slice(-MAX_STATUS_TASKS) }))
        : missions.filter((mission) => this.recentMissionIds.includes(mission.id)),
      ...(runtimeDescription ? { runtime: runtimeDescription } : {}),
      ...(context ? { context } : {}),
      handoff: this.handoff,
    };
  }

  private async reply(input: unknown): Promise<ControlReply> {
    if (this.closed) return failure("session_closing");
    if (!input || typeof input !== "object") return failure("invalid_request");
    const request = input as Record<string, unknown>;
    if (request.version !== VERSION) return failure("unsupported_version");
    if (request.op === "ping") {
      if (typeof request.nonce !== "string" || request.nonce.length < 1 || request.nonce.length > 128)
        return failure("invalid_nonce");
      return { version: VERSION, ok: true, data: { ...(await this.status(false)), nonce: request.nonce } };
    }
    if (request.op === "status") return { version: VERSION, ok: true, data: await this.status() };
    if (request.op === "maintenance") {
      if (!this.maintenance) return failure("maintenance_unavailable");
      try {
        const parsed = parseMaintenanceRequest(request.request);
        if (parsed.expectedInstanceId !== this.instanceId) return failure("stale_session_instance");
        const maintenance = await this.maintenance.submit(parsed);
        return { version: VERSION, ok: true, data: { ...(await this.status()), maintenance } };
      } catch (error) {
        return failure(redactSecrets(error instanceof Error ? error.message : "maintenance_failed"));
      }
    }
    if (request.op === "ask") return this.ask(request);
    if (request.op === "handoff") return this.setHandoff(request);
    if (request.op !== "note") return failure("unknown_operation");
    if (typeof request.messageId !== "string" || !/^[0-9a-f-]{36}$/.test(request.messageId))
      return failure("invalid_message_id");
    if (
      typeof request.text !== "string" ||
      !request.text.trim() ||
      Buffer.byteLength(request.text) > NOTE_BYTES ||
      hasUnsafeTerminalControl(request.text)
    )
      return failure("invalid_note");
    if (!this.onNote) return failure("notes_unavailable");
    if (!this.noteIds.has(request.messageId)) {
      try {
        await this.onNote(request.text);
      } catch {
        return failure("delivery_failed");
      }
      this.noteIds.add(request.messageId);
      if (this.noteIds.size > 128) this.noteIds.delete(this.noteIds.values().next().value!);
    }
    return { version: VERSION, ok: true, data: { ...(await this.status()), delivered: true } };
  }

  private async setHandoff(request: Record<string, unknown>): Promise<ControlReply> {
    if (typeof request.messageId !== "string" || !/^[0-9a-f-]{36}$/.test(request.messageId))
      return failure("invalid_message_id");
    if (request.state !== "handed_off" && request.state !== "active") return failure("invalid_state");
    let successor: HandoffSuccessor | null = null;
    if (request.successor !== undefined) {
      const raw = request.successor as Record<string, unknown> | null;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return failure("invalid_successor");
      successor = {};
      for (const key of ["paneId", "sessionId", "handoffId"] as const) {
        const value = raw[key];
        if (value === undefined) continue;
        if (typeof value !== "string" || !value || value.length > 200 || hasUnsafeTerminalControl(value))
          return failure("invalid_successor");
        successor[key] = value;
      }
    }
    // Idempotent: repeating the same mode and successor keeps the original `since`.
    const same =
      this.handoff.state === request.state && JSON.stringify(this.handoff.successor) === JSON.stringify(successor);
    if (!same) {
      this.handoff =
        request.state === "active"
          ? ACTIVE_HANDOFF
          : { state: "handed_off", successor, since: new Date().toISOString() };
      this.onHandoff?.(this.handoff);
    }
    return { version: VERSION, ok: true, data: await this.status() };
  }

  private async ask(request: Record<string, unknown>): Promise<ControlReply> {
    if (typeof request.messageId !== "string" || !/^[0-9a-f-]{36}$/.test(request.messageId))
      return failure("invalid_message_id");
    const text = request.text;
    if (
      typeof text !== "string" ||
      !text.trim() ||
      Buffer.byteLength(text) > ASK_MAX_TEXT_BYTES ||
      hasUnsafeTerminalControl(text)
    )
      return failure("invalid_ask");
    let timeoutMs = ASK_DEFAULT_TIMEOUT_MS;
    if (request.timeoutMs !== undefined) {
      if (typeof request.timeoutMs !== "number" || !Number.isFinite(request.timeoutMs) || request.timeoutMs < 1)
        return failure("invalid_timeout");
      timeoutMs = Math.min(Math.floor(request.timeoutMs), ASK_MAX_TIMEOUT_MS);
    }
    if (!this.askOptions) return failure("ask_unavailable");
    const known = this.asks.get(request.messageId);
    if (known) return known;
    if (this.askActive || !this.askOptions.isIdle()) return failure("busy");
    const id = request.messageId;
    this.askActive = true;
    const run = (async (): Promise<ControlReply> => {
      try {
        const answer = await this.askOptions!.run(text, timeoutMs);
        return { version: VERSION, ok: true, data: await this.status(), answer };
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        return failure(message === "timeout" ? "timeout" : message === "busy" ? "busy" : "ask_failed");
      } finally {
        this.askActive = false;
      }
    })();
    this.asks.set(id, run);
    void run.then((reply) => {
      // A failed ask is not remembered: the caller may retry the same id.
      if (!reply.ok) this.asks.delete(id);
    });
    if (this.asks.size > ASK_RESULT_CACHE) this.asks.delete(this.asks.keys().next().value!);
    return run;
  }

  async waitForMaintenance(): Promise<void> {
    await this.maintenance?.waitForIdle();
  }

  private handle(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let body = "";
    let done = false;
    const respond = (reply: ControlReply) => {
      if (done) return;
      done = true;
      socket.end(`${JSON.stringify(reply)}\n`, () => socket.destroy());
    };
    const deadline = setTimeout(() => respond(failure("request_timeout")), SOCKET_TIMEOUT_MS);
    deadline.unref();
    socket.once("close", () => {
      clearTimeout(deadline);
      this.sockets.delete(socket);
    });
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      if (done) return;
      body += chunk;
      const isAsk = /"op"\s*:\s*"ask"/.test(body.slice(0, 128));
      if (Buffer.byteLength(body) > (isAsk ? MAX_ASK_REQUEST_BYTES : MAX_REQUEST_BYTES))
        return respond(failure("request_too_large"));
      const newline = body.indexOf("\n");
      if (newline === -1) return;
      if (body.slice(newline + 1).trim()) return respond(failure("multiple_requests"));
      let request: unknown;
      try {
        request = JSON.parse(body.slice(0, newline));
      } catch {
        return respond(failure("invalid_json"));
      }
      // An ask legitimately outlives the short request deadline.
      if (isAsk) clearTimeout(deadline);
      void this.reply(request).then(respond, () => respond(failure("internal_error")));
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    await this.update;
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await unlink(this.socketPath).catch(() => {});
    // A hashed fallback dir is Pi's to leave behind only while a session runs in it.
    if (dirname(this.socketPath) !== this.stateRoot) await rmdir(dirname(this.socketPath)).catch(() => {});
    try {
      const existing = JSON.parse(await readFile(this.descriptorPath, "utf8"));
      if (existing.instanceId === this.instanceId) await unlink(this.descriptorPath);
    } catch {
      /* A missing or replaced descriptor is not ours to remove. */
    }
  }
}

export async function startSessionControl(options: StartSessionControlOptions): Promise<SessionControlServer> {
  return SessionControlServer.start({ ...options, rootDir: options.rootDir ?? sessionControlRoot() });
}

export async function discoverSessions(rootDir?: string): Promise<SessionDescriptor[]> {
  const roots = rootDir === undefined ? defaultDiscoveryRoots() : [rootDir];
  const groups = await Promise.all(roots.map(discoverSessionsInRoot));
  const found = new Map<string, SessionDescriptor>();
  for (const group of groups)
    for (const descriptor of group) if (!found.has(descriptor.instanceId)) found.set(descriptor.instanceId, descriptor);
  return [...found.values()].sort((a, b) => a.instanceId.localeCompare(b.instanceId));
}

async function discoverSessionsInRoot(rootDir: string): Promise<SessionDescriptor[]> {
  let names: string[];
  try {
    await verifyPrivateDirectory(rootDir);
    names = await readdir(rootDir);
  } catch {
    return [];
  }
  const found: SessionDescriptor[] = [];
  for (const name of names.filter((n) => /^[0-9a-f-]{36}\.json$/.test(n))) {
    try {
      const path = join(rootDir, name);
      const info = await lstat(path);
      if (
        !info.isFile() ||
        info.size > 4096 ||
        (info.mode & 0o777) !== 0o600 ||
        (process.getuid && info.uid !== process.getuid())
      )
        continue;
      const d = JSON.parse(await readFile(path, "utf8")) as SessionDescriptor;
      if (
        d.version !== VERSION ||
        d.instanceId !== name.slice(0, -5) ||
        d.socketPath !== controlSocketPath(rootDir, d.instanceId) ||
        typeof d.sessionId !== "string" ||
        typeof d.cwd !== "string" ||
        !Number.isInteger(d.pid) ||
        typeof d.heartbeatAt !== "string"
      )
        continue;
      found.push(d);
    } catch {
      /* A session may be replacing its descriptor concurrently. */
    }
  }
  return found.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
}

/**
 * Per-request client timeout. Loaded hosts answer `status` in 8-14 s, so the default is generous;
 * listing stays bounded because descriptors are probed concurrently and dead ones skip the socket.
 * Override with PI_ENGINEERING_SESSION_CONTROL_TIMEOUT_MS.
 */
export function sessionControlTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_ENGINEERING_SESSION_CONTROL_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULT_CLIENT_TIMEOUT_MS;
}

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export async function requestSession(
  descriptor: SessionDescriptor,
  request: ControlRequest,
  timeoutMs = sessionControlTimeoutMs(),
): Promise<ControlReply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(descriptor.socketPath);
    socket.setEncoding("utf8");
    let body = "";
    let settled = false;
    const fail = (error: Error) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(error);
      }
    };
    socket.setTimeout(timeoutMs);
    socket.on("timeout", () => fail(new Error("session_unresponsive")));
    socket.on("error", fail);
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => {
      if (settled) return;
      body += chunk;
      if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) return fail(new Error("response_too_large"));
      const newline = body.indexOf("\n");
      if (newline === -1) return;
      try {
        const reply = JSON.parse(body.slice(0, newline)) as ControlReply;
        if (reply.version !== VERSION || typeof reply.ok !== "boolean") return fail(new Error("invalid_reply"));
        if (
          reply.ok &&
          (!reply.data ||
            reply.data.instanceId !== descriptor.instanceId ||
            reply.data.pid !== descriptor.pid ||
            reply.data.sessionId !== descriptor.sessionId)
        )
          return fail(new Error("session_identity_mismatch"));
        settled = true;
        socket.end();
        resolve(reply);
      } catch {
        fail(new Error("invalid_reply"));
      }
    });
    socket.on("end", () => {
      if (!settled) fail(new Error("incomplete_reply"));
    });
  });
}

export async function queryAllSessions(
  rootDir?: string,
  options: { concurrency?: number; timeoutMs?: number; fullStatus?: boolean } = {},
): Promise<SessionQueryResult[]> {
  const descriptors = await discoverSessions(rootDir);
  const results: SessionQueryResult[] = new Array(descriptors.length);
  const concurrency = Math.max(1, Math.min(32, Math.floor(options.concurrency ?? 8)));
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, descriptors.length) }, async () => {
      while (next < descriptors.length) {
        const index = next++;
        const descriptor = descriptors[index]!;
        if (processIsGone(descriptor.pid)) {
          results[index] = { descriptor, reachable: false, error: "session_process_gone" };
          continue;
        }
        try {
          const nonce = randomUUID();
          const reply = await requestSession(
            descriptor,
            options.fullStatus ? { version: VERSION, op: "status" } : { version: VERSION, op: "ping", nonce },
            options.timeoutMs ?? sessionControlTimeoutMs(),
          );
          const reachable =
            reply.ok &&
            (options.fullStatus || reply.data.nonce === nonce) &&
            reply.data.instanceId === descriptor.instanceId;
          results[index] = {
            descriptor,
            reachable,
            reply,
            ...(!reachable ? { error: "invalid_session_response" } : {}),
          };
        } catch (error) {
          results[index] = {
            descriptor,
            reachable: false,
            error: error instanceof Error ? error.message : "unreachable",
          };
        }
      }
    }),
  );
  return results;
}

/** Ask a session a follow-up question; resolves with the reply (`answer` on success, error "busy" to retry). */
export function askSession(
  descriptor: SessionDescriptor,
  text: string,
  options: { messageId?: string; timeoutMs?: number } = {},
): Promise<ControlReply> {
  const timeoutMs = options.timeoutMs ?? ASK_DEFAULT_TIMEOUT_MS;
  return requestSession(
    descriptor,
    { version: VERSION, op: "ask", messageId: options.messageId ?? randomUUID(), text, timeoutMs },
    // The server answers (or times out) itself; the socket waits a little longer.
    Math.min(timeoutMs, ASK_MAX_TIMEOUT_MS) + 10_000,
  );
}

/** Mark a session handed off (answer-only) or active again. */
export function setSessionHandoff(
  descriptor: SessionDescriptor,
  state: "handed_off" | "active",
  successor?: HandoffSuccessor,
  messageId: string = randomUUID(),
): Promise<ControlReply> {
  return requestSession(descriptor, {
    version: VERSION,
    op: "handoff",
    messageId,
    state,
    ...(successor ? { successor } : {}),
  });
}
