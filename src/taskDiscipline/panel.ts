import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { redactSecrets } from "../platform/redact.ts";
import { resolveMode } from "./config.ts";
import { contractHash, parseContract } from "./contract.ts";

const budget = 64 * 1024;
function tail(path: string, contract = false) {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (!contract && (e as NodeJS.ErrnoException).code === "ENOENT") return { text: "", truncated: false };
    throw e;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (contract && info.size > budget)) throw Error("Invalid contract source");
    const offset = Math.max(0, info.size - budget - 1);
    const buf = Buffer.alloc(info.size - offset);
    if (readSync(fd, buf, 0, buf.length, offset) !== buf.length) throw Error("Log changed");
    const newline = buf.indexOf(10);
    if (offset && newline < 0) throw Error("No complete record");
    return { text: buf.subarray(offset ? newline + 1 : 0).toString("utf8"), truncated: offset > 0 };
  } finally {
    closeSync(fd);
  }
}
function label(v: unknown) {
  return typeof v === "string" && /^[\w.:_-]{1,128}$/.test(v) ? redactSecrets(v) : undefined;
}
export function disciplinePanel(env: NodeJS.ProcessEnv) {
  const file = env.PI_TASK_CONTRACT_FILE;
  const enforcement = resolveMode(env);
  if (!file || enforcement === "off") return;
  try {
    const c = parseContract(JSON.parse(tail(file, true).text));
    if (!c.missionId) return;
    const recentDenials: { id: string; toolCallId?: string; rule?: string; enforced: boolean; revision: number }[] = [];
    const recentReviews: {
      id: string;
      type: string;
      resolution?: string;
      requestId?: string;
      deniedAction?: string;
    }[] = [];
    let truncated = false;
    let historyUnavailable = false;
    for (const [path, review] of [
      [env.PI_TASK_DISCIPLINE_LOG ?? join(dirname(file), "decisions.jsonl"), false],
      [`${file}.reviews.jsonl`, true],
    ] as const) {
      try {
        const log = tail(path);
        truncated ||= log.truncated;
        for (const line of log.text.split("\n").reverse()) {
          if (!line) continue;
          let row: Record<string, unknown>;
          try {
            row = JSON.parse(line);
            if (!row || typeof row !== "object") throw Error("Invalid record");
          } catch {
            historyUnavailable = true;
            continue;
          }
          if (row.missionId !== c.missionId || row.taskId !== c.taskId) continue;
          const id = label(row.id);
          if (!id) continue;
          if (review) {
            const type = label(row.type);
            if (
              type &&
              [
                "ScopeExpansionRequested",
                "ScopeExpansionResolved",
                "TaskContractAmended",
                "TaskContractCreated",
              ].includes(type)
            )
              recentReviews.push({
                id,
                type,
                requestId: label(row.requestId),
                deniedAction: label(row.deniedAction),
                resolution: row.resolution === "approved" || row.resolution === "rejected" ? row.resolution : undefined,
              });
          } else if (row.verdict === "deny" && typeof row.revision === "number") {
            recentDenials.push({
              id,
              rule: label(row.rule),
              toolCallId: label(row.toolCallId),
              enforced: row.enforced === true,
              revision: row.revision,
            });
          }
          const entries = review ? recentReviews : recentDenials;
          if (entries.length > 5) {
            entries.pop();
            truncated = true;
            break;
          }
        }
      } catch {
        historyUnavailable = true;
      }
    }
    return {
      missionId: c.missionId,
      mode: c.mode,
      enforcement,
      revision: c.policyRevision,
      contractHash: contractHash(c),
      recentDenials,
      recentReviews,
      truncated,
      historyUnavailable,
    };
  } catch {
    return undefined;
  }
}

// Per adapter, for display only. Authorization always uses the live provider.
export function panelReader(env?: NodeJS.ProcessEnv) {
  let last = "";
  let cached: ReturnType<typeof disciplinePanel>;
  return () => {
    const file = env?.PI_TASK_CONTRACT_FILE;
    if (!env || !file || resolveMode(env) === "off") return;
    const paths = [file, env.PI_TASK_DISCIPLINE_LOG ?? join(dirname(file), "decisions.jsonl"), `${file}.reviews.jsonl`];
    try {
      const key = JSON.stringify([
        resolveMode(env),
        paths.map((path) => {
          const st = lstatSync(path, { throwIfNoEntry: false });
          return [path, st?.dev, st?.ino, st?.ctimeMs, st?.mtimeMs, st?.size];
        }),
      ]);
      if (key !== last) {
        cached = disciplinePanel(env);
        last = cached && !cached.historyUnavailable ? key : "";
      }
      return structuredClone(cached);
    } catch {
      return undefined;
    }
  };
}
