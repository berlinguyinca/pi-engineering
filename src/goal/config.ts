/**
 * Goal mode settings, from the global engineering.yaml:
 *
 *   goal:
 *     evaluator_model: ""      # provider/id; empty means the session model
 *     no_progress_turns: 3     # 2 to 20
 */
import { join } from "node:path";
import { readYaml, unreadableReason } from "../lifecycle/policy.ts";
import { DEFAULT_NO_PROGRESS_TURNS } from "./decide.ts";

export interface GoalConfig {
  evaluatorModel: string;
  noProgressTurns: number;
}

export const DEFAULT_GOAL_CONFIG: GoalConfig = { evaluatorModel: "", noProgressTurns: DEFAULT_NO_PROGRESS_TURNS };

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** An invalid setting falls back to its default, with a note. */
export function parseGoalConfig(raw: unknown): { config: GoalConfig; notes: string[] } {
  const config = { ...DEFAULT_GOAL_CONFIG };
  const notes: string[] = [];
  if (raw === undefined || raw === null) return { config, notes };
  if (!isPlain(raw)) return { config, notes: ["goal ignored: not a mapping"] };
  const model = raw.evaluator_model;
  if (typeof model === "string" && (model.trim() === "" || /^[^/\s]+\/\S+$/.test(model.trim())))
    config.evaluatorModel = model.trim();
  else if (model !== undefined && model !== null)
    notes.push("goal.evaluator_model ignored: expected provider/id; using the session model");
  const turns = raw.no_progress_turns;
  if (typeof turns === "number" && Number.isInteger(turns) && turns >= 2 && turns <= 20) config.noProgressTurns = turns;
  else if (turns !== undefined && turns !== null)
    notes.push(`goal.no_progress_turns ignored: expected 2 to 20; using ${DEFAULT_NO_PROGRESS_TURNS}`);
  return { config, notes };
}

/** Read the block from `<agentDir>/engineering.yaml`. Never throws. */
export async function loadGoalConfig(agentDir: string): Promise<{ config: GoalConfig; notes: string[] }> {
  try {
    const { raw } = await readYaml(join(agentDir, "engineering.yaml"));
    return parseGoalConfig(isPlain(raw) ? raw.goal : undefined);
  } catch (error) {
    return {
      config: { ...DEFAULT_GOAL_CONFIG },
      notes: [`goal: engineering.yaml unreadable (${unreadableReason(error)})`],
    };
  }
}
