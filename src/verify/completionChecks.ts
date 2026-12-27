/**
 * What a verified and reviewed candidate must still satisfy before `/engineer` or `/tournament` merges it: design
 * evidence for UI changes (only with an `autospec:` block) and a clean reference sweep for every decision that drops a
 * name users read or type (issue #510). Each returned reason blocks the merge.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ArtifactStore } from "../artifacts/ArtifactStore.ts";
import type { Candidate, Evidence } from "../core/types.ts";
import type { GitRepo } from "../git/GitRepo.ts";
import type { Ledger } from "../ledger/Ledger.ts";
import { autospecConfigured } from "../lifecycle/autospecProbe.ts";
import { referenceSweepBlockers } from "./referenceSweep.ts";

export interface CompletionCheckInput {
  ledger: Ledger;
  artifacts: ArtifactStore;
  git: GitRepo;
  candidate: Candidate;
  agentDir?: string;
  /** Decisions the runtime wrote itself: prose about the work, not a decision to drop something. */
  ignoreDecisions?: ReadonlySet<string>;
}

export async function completionBlockers(input: CompletionCheckInput): Promise<string[]> {
  return [...(await designBlockers(input)), ...(await sweepBlockers(input))];
}

async function designBlockers({ git, candidate, agentDir }: CompletionCheckInput): Promise<string[]> {
  const options = agentDir ? { agentDir } : {};
  if (!(await autospecConfigured(git.root, options))) return [];
  try {
    const provider = await import("../integrations/autospec/provider.ts");
    const config = await provider.loadAutoSpecConfig(git.root, options);
    // The branch, not the recorded head: it is what gets merged, also when the worker committed by itself.
    const candidateSha = await git.resolveCommit(candidate.branch);
    if (!candidateSha) throw new Error(`branch ${candidate.branch} has no commit`);
    const reasons = provider.missionDesignGateReasons(config, {
      repoRoot: git.root,
      candidates: [{ baseSha: candidate.base_commit, candidateSha }],
    });
    if (reasons.length === 0) return [];
    return [
      ...reasons,
      "design_gate: commit the UI change first, run the design gates on that commit, then add their report",
    ];
  } catch (error) {
    // Configured but not usable must block, never switch the gate off.
    return [
      `autospec_config: the design gate could not run: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
}

async function sweepBlockers(input: CompletionCheckInput): Promise<string[]> {
  const { ledger, candidate, ignoreDecisions } = input;
  const blockers: string[] = [];
  for (const decision of ledger.listEntities("decision", candidate.work_item_id)) {
    if (decision.status === "rejected" || ignoreDecisions?.has(decision.id)) continue;
    const evidence = decision.evidence.flatMap((id): Evidence[] => {
      const record = ledger.getEvidence(id);
      return record ? [record] : [];
    });
    const texts = new Map<string, string[] | null>();
    for (const uri of evidence.flatMap((record) => record.artifacts)) texts.set(uri, await readSweep(input, uri));
    const reasons = referenceSweepBlockers({
      statement: decision.claim,
      evidence,
      readArtifact: (uri) => texts.get(uri) ?? null,
    });
    if (reasons.length === 0) continue;
    blockers.push(
      ...reasons,
      `${decision.id}: search the repository for the dropped name with grep -rFn, fix what users still read, and record the search with ledger_evidence (kind "references", entity "${decision.id}"). If it finds nothing, record the output "0 hits".`,
    );
  }
  return blockers;
}

/** `ledger_evidence` stores the output in the artifact store; older records hold a repository path. */
async function readSweep({ artifacts, git }: CompletionCheckInput, uri: string): Promise<string[] | null> {
  try {
    const text = uri.startsWith("artifact://")
      ? await artifacts.readContentByUri(uri)
      : /^[a-z+][a-z0-9+.-]*:\/\//i.test(uri)
        ? undefined
        : await readFile(resolve(git.root, uri), "utf8");
    return text === undefined ? null : text.split("\n");
  } catch {
    return null;
  }
}
