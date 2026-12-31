/**
 * The lineage emitter for the short-lived CLIs (`plan`, `plan --from-autospec`, GitHub sync).
 *
 * Pi remains the authority; the CLIs only PROJECT what they hold into the Herdr graph, through the same LineageEmitter
 * every other hook uses (so room/workspace scope, visibility, the instance stamp and keyed event ids apply). Absent
 * emitter = no-op: a standalone Pi with no `herdr:` block emits and connects to nothing.
 */

import { join } from "node:path";
import type { LineageEmitter } from "./lineage.ts";
import { loadLineageEmitter } from "./lineageConfig.ts";

export interface PlanCliLineageDeps {
  /** Test seam: the emitter to use instead of the one the global YAML configures (null = none). */
  emitter?: unknown;
  /** Test seams for the YAML-built emitter: where its outbox lives and which fetch it uses. */
  lineageDir?: string;
  fetch?: typeof globalThis.fetch;
}

/**
 * The emitter for a short-lived CLI: built ONLY from the `herdr:` block of the GLOBAL engineering.yaml (same agent-dir
 * rule as the other CLI settings: `PI_CODING_AGENT_DIR` in the injected env, else `~/.pi/agent`). No block, no
 * `lineage: true`, an unsafe key file or a bad URL => null, and the CLI does not touch the network.
 */
export async function loadPlanCliLineage(
  env: NodeJS.ProcessEnv,
  deps: PlanCliLineageDeps = {},
): Promise<LineageEmitter | null> {
  if (deps.emitter !== undefined) return null; // an injected plan emitter (tests) replaces the YAML-built one
  const agentDir = env.PI_CODING_AGENT_DIR ?? join(env.HOME ?? "~", ".pi", "agent");
  return loadLineageEmitter({
    yamlOnly: true,
    agentDir,
    ...(deps.lineageDir ? { envelopeDir: deps.lineageDir } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
}
