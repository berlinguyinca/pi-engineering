/**
 * Lean default tool set.
 *
 * Every active tool's declaration (name, description, JSON schema) is resent on every
 * request. Measured over real sessions, the model called only `ledger_claim` of this
 * extension's tools, so by default only the tools that earn that cost are declared:
 *
 *   - `ledger_claim`: the one tool the model actually uses.
 *   - `ledger_evidence`: ledger_claim refuses a claim that states a count unless it cites the
 *     EVID- id (or artifact:// URI) of recorded output containing that number, and
 *     ledger_evidence is the only tool that creates such an id. A model must never be told to
 *     cite something it cannot create, so the two travel together.
 *
 * The rest stay registered with exposure `deferred` and `defaultActive: false`. In pi 1.8.0
 * (dist/core/agent-session.js, the callable-tool set) a `deferred` tool is callable from
 * `codemode` scripts whether active or not and findable with `searchTools()` / `tool_search`,
 * while a `direct` tool that is merely inactive is NOT callable from codemode. That is why the
 * inactive tools are `deferred` and not plain `defaultActive: false`.
 *
 * Operator controls: PI_ENGINEERING_TOOLS=lean|all (default lean) and `/engineering-tools`.
 */

/** Declared to the model by default. */
export const LEAN_ACTIVE_TOOLS: readonly string[] = ["ledger_claim", "ledger_evidence"];

/** Every model tool this extension registers. Anything else in pi's tool list is not ours to touch. */
export const ENGINEERING_MODEL_TOOLS: readonly string[] = [
  "ledger_read",
  "ledger_claim",
  "ledger_evidence",
  "artifact_read",
  "repo_search",
  "symbol",
  "tests_for",
  "subagent",
];

/**
 * The delivery gate's evidence tools (src/delivery/register.ts). Their four declarations cost
 * about 600-700 tokens on every request, and outside a delivery task nothing asks for them. In
 * lean mode they are registered deferred (callable from codemode, findable with tool_search) and
 * declared only once the gate classifies the conversation as a delivery task, in the same
 * before_agent_start that injects the brief telling the model to call them.
 */
export const DELIVERY_VERIFY_TOOLS: readonly string[] = ["verify_web", "verify_deploy", "verify_stubs", "verify_ci"];

export type ToolProfile = "lean" | "all";

/** `PI_ENGINEERING_TOOLS`: `all` declares every tool; anything else (or unset) is `lean`. */
export function resolveToolProfile(env: NodeJS.ProcessEnv = process.env): ToolProfile {
  return /^all$/i.test((env.PI_ENGINEERING_TOOLS ?? "").trim()) ? "all" : "lean";
}

/** The operator's `/engineering-tools` choice for this process; survives a runtime generation handover. */
let sessionProfile: ToolProfile | undefined;

export function setSessionToolProfile(profile: ToolProfile | undefined): void {
  sessionProfile = profile;
}

export function currentToolProfile(env: NodeJS.ProcessEnv = process.env): ToolProfile {
  return sessionProfile ?? resolveToolProfile(env);
}

/**
 * The tools to hand to `registerTool` for a profile. `all` returns them untouched. `lean` keeps
 * the lean set direct and marks the others deferred and inactive; it never alters a tool's name,
 * schema or behavior.
 */
export function applyToolProfile<T extends { name: string }>(
  tools: T[],
  profile: ToolProfile = currentToolProfile(),
): T[] {
  if (profile === "all") return tools;
  return tools.map((tool) =>
    LEAN_ACTIVE_TOOLS.includes(tool.name) ? tool : { ...tool, exposure: "deferred" as const, defaultActive: false },
  );
}

/** The slice of the Pi API the session toggle needs. */
export interface ActiveToolsHost {
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
}

/**
 * Switch this session's declared set. Only this extension's tools are added or removed; every
 * other active tool (pi's own, other extensions') is passed through unchanged and in order.
 */
export function switchToolProfile(host: ActiveToolsHost, profile: ToolProfile): string[] {
  const ours = new Set(ENGINEERING_MODEL_TOOLS);
  const foreign = host.getActiveTools().filter((name) => !ours.has(name));
  const wanted = profile === "all" ? ENGINEERING_MODEL_TOOLS : LEAN_ACTIVE_TOOLS;
  const next = [...foreign, ...wanted];
  host.setActiveTools(next);
  setSessionToolProfile(profile);
  return next;
}
