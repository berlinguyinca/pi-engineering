import { resolve } from "node:path";
import { runExternalEntry } from "../orchestration/externalEntry.ts";
import { readAutospecFlags } from "../orchestration/missionMode.ts";
import { type AutoSpecAdapter, type AutoSpecOwner, StaleFencingTokenError } from "./Adapters.ts";
import { createConcreteAutoSpecAdapter } from "./AutoSpecAdapter.ts";
import { type AutoSpecBackendOptions, createAutospecBackends } from "./autospecBackends.ts";

const pending = new Map<string, Promise<unknown>>();
function serialized<T>(path: string, work: () => Promise<T>) {
  const previous = pending.get(path) ?? Promise.resolve();
  const result = previous.then(work, work);
  const tail = result.catch(() => {});
  pending.set(path, tail);
  void tail.then(() => {
    if (pending.get(path) === tail) pending.delete(path);
  });
  return result;
}
class StaleReceipt extends Error {}
interface ManagedOptions {
  store: string;
  repository: string;
  owner: AutoSpecOwner;
  backend?: AutoSpecBackendOptions;
}
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Bind a trusted controller to a dedicated external-entry store. Never starts a scheduler. */
export function openManagedAutoSpec(options: ManagedOptions, env: NodeJS.ProcessEnv = process.env) {
  const flags = readAutospecFlags(env);
  if (!flags.enabled || !flags.managedEnabled) return null;
  const { repository } = options;
  const store = resolve(options.store);
  const owner = { ...options.owner };
  if (!owner.ownerId.trim() || !Number.isSafeInteger(owner.fencingToken) || owner.fencingToken < 0)
    throw Error("Invalid AutoSpec owner");
  const externalOwner = JSON.stringify(["managed-v1", owner.ownerId, owner.fencingToken]);
  const leases = new Map<string, number>();
  const matches = (caller: AutoSpecOwner) =>
    caller.ownerId === owner.ownerId && caller.fencingToken === owner.fencingToken;
  const call = (action: "submit" | "observe" | "cancel", payload: Record<string, unknown>) =>
    serialized(store, async () => {
      let response = "";
      let diagnostic = "";
      const code = await runExternalEntry(
        [action, "--store", store],
        JSON.stringify({ ...payload, ownerId: externalOwner }),
        env,
        {
          write: (text) => {
            response += text;
          },
          error: (text) => {
            diagnostic += text;
          },
        },
        action === "submit",
      );
      if (code === 1 && response && JSON.parse(response).result === "stale") throw new StaleReceipt();
      if (code !== 0) throw Error(`AutoSpec ${action} refused: ${diagnostic.trim() || "external entry conflict"}`);
      const result: unknown = JSON.parse(response);
      if (!record(result)) throw Error("Invalid external entry response");
      return result;
    });
  const receipt = (missionId: string) => {
    const fencingToken = leases.get(missionId);
    if (fencingToken === undefined) throw Error("Resubmit the original specification to recover a receipt");
    return { missionId, fencingToken };
  };
  const concrete = createConcreteAutoSpecAdapter({
    async submit(sub) {
      if (!matches(sub.owner)) throw Error("AutoSpec owner mismatch");
      const idempotencyKey = JSON.stringify(["managed-v1", sub.idempotencyKey]);
      const r = await call("submit", {
        idempotencyKey,
        title: sub.taskId,
        goal: sub.request,
        repository,
        baseRef: sub.baseSha || "HEAD",
      });
      if (typeof r.missionId !== "string" || typeof r.fencingToken !== "number") throw Error("Invalid submit receipt");
      leases.set(r.missionId, r.fencingToken);
      return { missionId: r.missionId, fencingToken: owner.fencingToken, created: r.result === "created" };
    },
    async observe(missionId) {
      const { mission } = await call("observe", receipt(missionId));
      if (!record(mission) || typeof mission.canonicalState !== "string") throw Error("Invalid mission snapshot");
      return { missionId, canonicalState: mission.canonicalState };
    },
    async cancel(missionId, caller, reason) {
      if (!matches(caller)) throw Error("AutoSpec owner mismatch");
      const r = await call("cancel", { ...receipt(missionId), reason });
      return { cancelled: r.result === "cancelled" };
    },
  });
  const known = new Map<string, string>();
  const adapter: AutoSpecAdapter = {
    name: "autospec",
    async submit(sub) {
      const key = JSON.stringify([sub.missionId, sub.idempotencyKey]);
      const spec = JSON.stringify([sub.taskId, sub.request, sub.baseSha]);
      if (!matches(sub.owner) || !sub.idempotencyKey.trim() || (known.has(key) && known.get(key) !== spec))
        return { accepted: false, externalId: "", reason: "owner or submission mismatch" };
      known.set(key, spec);
      return concrete.submit({ ...sub, idempotencyKey: key });
    },
    async observe(id, caller) {
      if (!matches(caller)) throw Error("AutoSpec owner mismatch");
      try {
        return await concrete.observe(id, caller);
      } catch (error) {
        if (error instanceof StaleReceipt)
          throw new StaleFencingTokenError(id, caller, {
            ownerId: "external-entry",
            fencingToken: receipt(id).fencingToken,
          });
        throw error;
      }
    },
    async cancel(id, caller, reason) {
      if (!matches(caller)) return { cancelled: false, stale: true };
      try {
        return await concrete.cancel(id, caller, reason);
      } catch (error) {
        if (error instanceof StaleReceipt) return { cancelled: false, stale: true };
        throw error;
      }
    },
  };
  const backends = createAutospecBackends(env, adapter, owner, options.backend);
  return backends ? { adapter, executor: backends.executor } : null;
}
