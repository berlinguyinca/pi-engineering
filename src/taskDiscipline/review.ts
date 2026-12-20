import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { ExclusiveFileLock } from "../platform/eventstore/fileLock.ts";
import { redactSecrets } from "../platform/redact.ts";
import { type TaskContract, approveAmendment, contractHash, parseContract } from "./contract.ts";
import type { Decision } from "./engine.ts";
import { isWithin, resolvePath } from "./pathScope.ts";
function rows<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  if (!lstatSync(file).isFile()) throw Error("Expected a regular log");
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}
export function missionDecisions(file: string, mission: string) {
  return rows<Decision>(file).filter((d) => d.missionId === mission);
}
function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function scopeRequest(c: TaskContract, d: Decision, evidence: string) {
  if (
    !c.missionId ||
    c.missionId !== d.missionId ||
    c.taskId !== d.taskId ||
    c.policyRevision !== d.revision ||
    d.contractHash !== contractHash(c) ||
    !d.enforced ||
    d.verdict !== "deny"
  )
    throw Error("Stale or unrelated decision");
  if (!evidence.trim() || evidence.length > 1024 || !d.deniedTarget)
    throw Error("Provide an exact denial and evidence");
  const target = d.deniedTarget;
  if (redactSecrets(target) !== target || /\p{C}/u.test(target)) throw Error("Unsafe target");
  let requestedScope: { writeRoots: string[] } | { allowedHosts: string[] };
  if (d.rule === "write.outside_roots" && isAbsolute(target) && resolve(target) === target && target !== "/") {
    const actual = resolvePath(target, "/");
    if (
      !actual.ok ||
      actual.path !== target ||
      lstatSync(target, { throwIfNoEntry: false })?.isDirectory() ||
      c.protectedPaths?.some((p) => isWithin(target, p) || isWithin(p, target))
    )
      throw Error("Target changed");
    requestedScope = { writeRoots: [target] };
  } else if (d.rule === "host.not_allowed" && /^[a-z0-9][a-z0-9.-]{0,252}$/i.test(target))
    requestedScope = { allowedHosts: [target] };
  else throw Error("Unsupported expansion");
  const data = {
    missionId: c.missionId,
    taskId: c.taskId,
    goal: redactSecrets(c.objective),
    deniedAction: d.id,
    reason: redactSecrets(evidence),
    requestedScope,
    policyRevision: c.policyRevision + 1,
    contractHash: contractHash(c),
    source: fingerprint(c),
  };
  return { ...data, digest: fingerprint(data) };
}
function read(file: string) {
  if (!lstatSync(file).isFile()) throw Error("Expected a regular contract");
  return parseContract(JSON.parse(readFileSync(file, "utf8")));
}
function requestData(file: string, log: string, id: string, evidence: string) {
  const c = read(file);
  const d = rows<Decision>(log)
    .reverse()
    .find((row) => row.id === id && row.missionId === c.missionId && row.taskId === c.taskId);
  if (!d) throw Error("Unknown decision");
  const proposal = scopeRequest(c, d, evidence);
  if ("writeRoots" in proposal.requestedScope) {
    const target = proposal.requestedScope.writeRoots[0]!;
    if ([dirname(file), log].some((p) => isWithin(target, p) || isWithin(p, target))) throw Error("Protected state");
  }
  return proposal;
}
function record(file: string, data: object) {
  const fd = openSync(
    `${file}.reviews.jsonl`,
    constants.O_NOFOLLOW | constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND,
    0o600,
  );
  try {
    writeFileSync(fd, `${JSON.stringify({ ...data, timestamp: new Date().toISOString() })}\n`);
  } finally {
    closeSync(fd);
  }
}
export async function requestReview(file: string, log: string, id: string, evidence: string) {
  const lock = await ExclusiveFileLock.acquire(file);
  try {
    const entry = { type: "ScopeExpansionRequested", id: randomUUID(), ...requestData(file, log, id, evidence) };
    record(file, entry);
    return entry;
  } finally {
    lock.release();
  }
}
type Request = Awaited<ReturnType<typeof requestReview>>;
export function previewReview(file: string, log: string, id: string, digest: string) {
  const events = rows<Request & { requestId?: string }>(`${file}.reviews.jsonl`);
  const request = events.find((e) => e.id === id && e.type === "ScopeExpansionRequested");
  if (!request || events.some((e) => e.requestId === id) || request.digest !== digest)
    throw Error("Unknown, changed or resolved request");
  const fresh = requestData(file, log, request.deniedAction, request.reason);
  if (fresh.digest !== digest) throw Error("Stale request");
  return fresh;
}
export async function resolveReview(
  file: string,
  log: string,
  id: string,
  digest: string,
  resolution: "approved" | "rejected",
) {
  const lock = await ExclusiveFileLock.acquire(file);
  try {
    const fresh = previewReview(file, log, id, digest);
    const current = read(file);
    if (fingerprint(current) !== fresh.source) throw Error("Contract changed");
    if (resolution === "approved") {
      const delta = fresh.requestedScope;
      const scope =
        "writeRoots" in delta
          ? { writeRoots: [...current.writeRoots, ...delta.writeRoots] }
          : { allowedHosts: [...current.allowedHosts, ...delta.allowedHosts] };
      const next = parseContract(approveAmendment(current, scope, id));
      const tmp = `${file}.${randomUUID()}`;
      writeFileSync(tmp, JSON.stringify(next, null, 2), { flag: "wx", mode: 0o600 });
      renameSync(tmp, file);
      record(file, {
        type: "TaskContractAmended",
        id: randomUUID(),
        taskId: next.taskId,
        missionId: next.missionId,
        policyRevision: next.policyRevision,
        contractHash: contractHash(next),
        approvedAmendmentIds: next.approvedAmendmentIds,
      });
    }
    record(file, {
      type: "ScopeExpansionResolved",
      id: randomUUID(),
      missionId: current.missionId,
      taskId: current.taskId,
      requestId: id,
      resolution,
    });
  } finally {
    lock.release();
  }
}
