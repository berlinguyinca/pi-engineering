/**
 * Missions as an earlier version left them: an `orchestration.jsonl` in the checkout, which the runtime imports the
 * first time it opens there. Call this before opening the runtime.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { MissionStore } from "../../src/orchestration/missionStore.ts";
import { MissionObservability } from "../../src/orchestration/observability/MissionObservability.ts";
import { JsonlEventStore } from "../../src/platform/eventstore/jsonl.ts";

export async function writeOldMissions<T>(
  repo: string,
  write: (store: MissionStore, observability: MissionObservability) => T,
): Promise<T> {
  const dir = join(repo, ".pi-eng");
  await mkdir(dir, { recursive: true });
  const backend = await JsonlEventStore.open(join(dir, "orchestration.jsonl"));
  const store = MissionStore.open(backend);
  const observability = MissionObservability.open({ backend, store });
  const result = write(store, observability);
  await store.flush();
  await observability.flush();
  await backend.close();
  return result;
}

/** One mission with the given title; nothing else set. */
export function oldMission(store: MissionStore, repo: string, title: string, extra: Record<string, unknown> = {}) {
  return store.createMission({
    title,
    goal: title,
    user_request: title,
    repository: repo,
    base_ref: "",
    risk_profile: "low",
    workflow_class: "engineering",
    ...extra,
  });
}
