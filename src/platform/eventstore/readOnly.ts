/**
 * The mission history is read-only: missions are retired (issue #749) and new work is kept on the Engineering Ledger.
 * Every writer reaches the event store through its append methods, so refusing them there also covers writers added
 * later.
 */
import type { EventStoreBackend } from "./backend.ts";

export const MISSIONS_RETIRED =
  "Missions are retired: old ones can be read, but not started, resumed or changed. Use /engineer <goal> or /execute <request> for new work.";

export class MissionsRetiredError extends Error {
  constructor() {
    super(MISSIONS_RETIRED);
    this.name = "MissionsRetiredError";
  }
}

const readOnly = new WeakSet<EventStoreBackend>();

/** The same store with every append refused. Reads, refreshes and close still reach the original. */
export function refuseWrites<T extends EventStoreBackend>(backend: T): T {
  const refuse = async (): Promise<never> => {
    throw new MissionsRetiredError();
  };
  const refused: Partial<Record<PropertyKey, unknown>> = {
    append: refuse,
    appendAll: refuse,
    appendConditionally: refuse,
  };
  const guarded = new Proxy(backend, {
    get(target, key) {
      if (key in refused) return refused[key];
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  readOnly.add(guarded);
  return guarded;
}

/** Fail at the call instead of in the background, where a queued write would only be logged. */
export function assertWritable(backend: EventStoreBackend): void {
  if (readOnly.has(backend)) throw new MissionsRetiredError();
}
