/**
 * Where Pi reaches its Herdr control plane, from the GLOBAL engineering YAML only (no environment variables):
 *
 *   herdr:
 *     url: https://herdr.example.org          # https, or http only for localhost / 127.0.0.1 / ::1
 *     api_key_file: /home/me/.config/herdr/key # absolute, mode 0600, owned by you, one line
 *     instance_id: pi-laptop-1                 # optional; names this Pi when several share one key
 *     lineage: true                            # optional (default false): emit typed lineage events
 *     visibility: room                         # optional private|room|org (default private)
 *     room_id: room-abc                        # optional: stamped on every lineage event
 *     workspace_id: ws-1                       # optional
 *
 * Herdr has no missions. An old config may still hold `mission_id` or `visibility: mission`: the first is ignored,
 * the second reads as `private` (the narrower scope), and each is warned about once. The connection stays on.
 *
 * A repository file cannot set it. Anything malformed or unsafe yields `null` plus a note and the caller stays
 * silent. The key is read from the file and never logged, copied into an error, or accepted inline.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readYaml } from "../../lifecycle/policy.ts";
import { emitTelemetry } from "../../telemetry/sink.ts";
import { ControlPlaneIngest } from "./ControlPlaneIngest.ts";
import { VISIBILITY_SCOPES, type VisibilityScope } from "./envelope.ts";
import type { EnvelopeStore } from "./envelopeStore.ts";

export interface HerdrConnection {
  baseUrl: string;
  apiKey?: string;
  instanceId?: string;
  /** `lineage: true` in the YAML block. */
  lineage?: boolean;
  visibility?: VisibilityScope;
  roomId?: string;
  workspaceId?: string;
}

const SCOPE_KEYS = ["room_id", "workspace_id"] as const;
/** `mission_id` is retired: still accepted so that an old config does not switch the connection off. */
const KNOWN_KEYS = new Set([
  "url",
  "api_key_file",
  "instance_id",
  "lineage",
  "visibility",
  "mission_id",
  ...SCOPE_KEYS,
]);

const warnedRetired = new Set<string>();
/** Test hook: let the once-per-process warnings fire again. */
export function resetRetiredHerdrKeyWarnings(): void {
  warnedRetired.clear();
}

function warnRetired(name: string, effect: string): void {
  if (warnedRetired.has(name)) return;
  warnedRetired.add(name);
  emitTelemetry({
    level: "warning",
    key: `herdr-retired:${name}`,
    text: `engineering.yaml: \`${name}\` is retired (Herdr has no missions) and ${effect}; remove it`,
  });
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
const INSTANCE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_KEY_FILE = 4096;

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Validate a control plane URL: https (http only on exact loopback), no userinfo, query or fragment. */
export function checkHerdrUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash || /[?#]/.test(raw)) return null;
  if (u.protocol === "https:") return u;
  if (u.protocol === "http:" && LOOPBACK.has(u.hostname)) return u;
  return null;
}

/** Pure: what is wrong with a key file's stat, given the current user's uid (undefined on platforms without one). */
export function keyFileStatProblem(
  st: { mode: number; uid: number; size: number; isFile(): boolean },
  uid: number | undefined,
): string | null {
  if (!st.isFile()) return "api_key_file is not a regular file";
  if ((st.mode & 0o077) !== 0) return "api_key_file must not be readable by group or others (mode 0600)";
  if (uid !== undefined && st.uid !== uid) return "api_key_file must be owned by the current user";
  if (st.size > MAX_KEY_FILE) return "api_key_file is too large";
  return null;
}

function readKeyFile(path: string): { key: string } | { error: string } {
  if (!isAbsolute(path)) return { error: "api_key_file must be an absolute path" };
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return { error: "api_key_file cannot be read" };
  }
  const problem = keyFileStatProblem(st, typeof process.getuid === "function" ? process.getuid() : undefined);
  if (problem) return { error: problem };
  const key = readFileSync(path, "utf8").trim();
  if (!key) return { error: "api_key_file is empty" };
  for (const ch of key) {
    const c = ch.charCodeAt(0);
    if (c <= 0x1f || c === 0x7f) return { error: "api_key_file must hold a single line" };
  }
  return { key };
}

/** Why the file could not be read, without the parser's message: that quotes the file, which may hold a secret. */
function unreadableReason(err: unknown): string {
  const { code, linePos } = err as { code?: unknown; linePos?: Array<{ line: number; col: number }> };
  if (typeof code !== "string") return "invalid YAML";
  const at = linePos?.[0];
  return at ? `${code} at line ${at.line}, column ${at.col}` : code;
}

/** The `herdr:` block of the global `engineering.yaml`, or null (with a note) when absent or unsafe. */
export async function loadHerdrConnection(
  agentDir: string,
): Promise<{ connection: HerdrConnection | null; notes: string[] }> {
  // Process-level off switch, set by the test harness (test/support/isolatedState.ts).
  // A developer/fleet machine's live connection config must never activate inside a
  // test process: tests would POST fake lifecycle events to the real control plane
  // AND those background POSTs corrupt global-fetch stubs in unrelated tests (a
  // fleet host turned an expected 2 probe attempts into 5 via 3 stray ingests).
  // Tests that exercise the connection layer clear this explicitly.
  if (process.env.HERDR_DISABLED === "1") {
    return { connection: null, notes: ["herdr off: disabled by HERDR_DISABLED"] };
  }
  let raw: unknown;
  try {
    raw = (await readYaml(join(agentDir, "engineering.yaml"))).raw;
  } catch (err) {
    return { connection: null, notes: [`herdr off: engineering.yaml unreadable (${unreadableReason(err)})`] };
  }
  const block = isPlain(raw) ? raw.herdr : undefined;
  if (block === undefined) return { connection: null, notes: [] };
  const off = (note: string) => ({ connection: null, notes: [`herdr off: ${note}`] });
  if (!isPlain(block)) return off("`herdr` must be a mapping");
  const unknown = Object.keys(block).filter((k) => !KNOWN_KEYS.has(k));
  if (unknown.length) return off(`unknown keys ${unknown.join(", ")}`);
  if (typeof block.url !== "string") return off("`herdr.url` is required");
  const url = checkHerdrUrl(block.url);
  if (!url) return off("`herdr.url` must be https (http only for localhost, 127.0.0.1 or ::1) without credentials");
  const out: HerdrConnection = { baseUrl: url.toString().replace(/\/+$/, "") };
  if (block.api_key_file !== undefined) {
    if (typeof block.api_key_file !== "string") return off("`herdr.api_key_file` must be a path");
    const k = readKeyFile(block.api_key_file);
    if ("error" in k) return off(k.error);
    out.apiKey = k.key;
  }
  if (block.instance_id !== undefined) {
    if (typeof block.instance_id !== "string" || !INSTANCE_RE.test(block.instance_id)) {
      return off("`herdr.instance_id` must be 1-128 of A-Za-z0-9._:-");
    }
    out.instanceId = block.instance_id;
  }
  if (block.lineage !== undefined) {
    if (typeof block.lineage !== "boolean") return off("`herdr.lineage` must be true or false");
    out.lineage = block.lineage;
  }
  if (block.mission_id !== undefined) warnRetired("herdr.mission_id", "is ignored");
  if (block.visibility === "mission") {
    warnRetired("herdr.visibility: mission", "is read as private");
    out.visibility = "private";
  } else if (block.visibility !== undefined) {
    const visibility = VISIBILITY_SCOPES.find((v) => v === block.visibility);
    if (!visibility) return off("`herdr.visibility` must be private, room or org");
    out.visibility = visibility;
  }
  for (const key of SCOPE_KEYS) {
    const v = block[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || !INSTANCE_RE.test(v)) return off(`\`herdr.${key}\` must be 1-128 of A-Za-z0-9._:-`);
    if (key === "room_id") out.roomId = v;
    else out.workspaceId = v;
  }
  return { connection: out, notes: [] };
}

/** The ingest emitter built from the same YAML block (replaces the environment variables). */
export function createIngestFromConnection(
  conn: HerdrConnection,
  hostId: string,
  opts: { envelopeStore?: EnvelopeStore; fetch?: typeof globalThis.fetch } = {},
): ControlPlaneIngest {
  // Without `envelopeStore` this is a v1 emitter: diagnostics() is undefined, so
  // createLineageEmitter({ingest}) returns null and it cannot carry lineage. Pass a store
  // (see createLineageFromConnection) for the durable v2 outbox lineage needs.
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (conn.apiKey) headers.set("x-api-key", conn.apiKey);
    let body = init?.body;
    if (body !== undefined && body !== null) {
      const parsed = JSON.parse(String(body)) as Record<string, unknown>;
      if (parsed.source === undefined) parsed.source = "pi";
      body = JSON.stringify(parsed);
    }
    return (opts.fetch ?? globalThis.fetch)(input, { ...init, headers, body, redirect: "error" });
  }) as typeof globalThis.fetch;
  return new ControlPlaneIngest({
    url: `${conn.baseUrl}/`,
    host: { hostId },
    fetch: fetchImpl,
    defaultScope: {
      ...(conn.workspaceId ? { workspaceId: conn.workspaceId } : {}),
      ...(conn.instanceId ? { agentInstanceId: conn.instanceId } : {}),
    },
    ...(opts.envelopeStore ? { envelopeStore: opts.envelopeStore } : {}),
  });
}
