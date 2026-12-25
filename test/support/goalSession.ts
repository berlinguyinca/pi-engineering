/**
 * A real Pi session with `/goal` installed and an offline scripted model.
 * Evaluator requests are told apart by their system prompt and never carry tools.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DefaultResourceLoader,
  type ExtensionAPI,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_GOAL_CONFIG, type GoalConfig } from "../../src/goal/config.ts";
import { type GoalDependencies, type GoalMode, installGoalMode } from "../../src/goal/install.ts";
import { verifierCheckRunner } from "../../src/goal/observe.ts";
import { GoalStore } from "../../src/goal/store.ts";
import type { GoalRecord } from "../../src/goal/types.ts";
import { removeTree } from "./removeTree.ts";
import {
  type ScriptReply,
  type ScriptTurn,
  type ScriptedModelServer,
  startScriptedModel,
} from "./scriptedModelServer.ts";

export const verdict = (value: string, reason = "because"): ScriptReply => ({
  kind: "text",
  text: JSON.stringify({ verdict: value, reason }),
});
export const text = (value: string): ScriptReply => ({ kind: "text", text: value });
export const bash = (command: string): ScriptReply => ({ kind: "tool", name: "bash", args: { command } });

export interface GoalScript {
  agent?: (turn: ScriptTurn, n: number) => ScriptReply;
  evaluator?: (turn: ScriptTurn, n: number) => ScriptReply;
}

export interface GoalSession {
  cwd: string;
  session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  model: ScriptedModelServer;
  /** The goal mode of the current extension generation. */
  goalMode(): GoalMode;
  notices: string[];
  /** The last text of the goal status line. */
  status(): string | undefined;
  /** User messages of the agent's requests, one per request. */
  prompts(): string[];
  evaluations(): ScriptTurn[];
  record(): Promise<GoalRecord>;
  until(what: string, done: () => boolean | Promise<boolean>): Promise<void>;
  /** Wait until a paused, met or otherwise stopped goal is on disk and the session is idle. */
  stopped(): Promise<GoalRecord>;
  close(): Promise<void>;
}

const isEvaluator = (turn: ScriptTurn) => turn.system.startsWith("You judge whether");

export async function startGoalSession(
  script: GoalScript,
  opts: {
    mode?: "tui" | "rpc" | "print";
    config?: Partial<GoalConfig>;
    deps?: Partial<GoalDependencies>;
    extra?: (pi: ExtensionAPI) => void;
    cwd?: string;
    sessionManager?: SessionManager;
    /** Extension errors the test provokes; any other fails it. */
    expectedError?: RegExp;
  } = {},
): Promise<GoalSession> {
  const root = mkdtempSync(join(tmpdir(), "pi-goal-session-"));
  const agentDir = join(root, "agent");
  const cwd = opts.cwd ?? join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  let agentTurns = 0;
  let evaluatorTurns = 0;
  const model = await startScriptedModel((turn) =>
    isEvaluator(turn)
      ? (script.evaluator?.(turn, ++evaluatorTurns) ?? verdict("not_met"))
      : (script.agent?.(turn, ++agentTurns) ?? text("working")),
  );
  const modelsPath = join(agentDir, "models.json");
  writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: model.baseUrl,
          apiKey: "x",
          api: "openai-completions",
          models: [{ id: "scripted", name: "scripted", contextWindow: 100_000, maxTokens: 1000 }],
        },
      },
    }),
  );
  // A failed request ends the turn at once instead of being retried for seconds.
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  let goalMode: GoalMode | undefined;
  const settingsManager = SettingsManager.create(cwd, agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      (pi: ExtensionAPI) => {
        goalMode = installGoalMode(pi, {
          repoRoot: (dir) => dir,
          workspace: (dir) => dir,
          runChecks: verifierCheckRunner(async () => {
            throw new Error("no artifact store in this test");
          }),
          sealKey: async () => "test-key",
          startGraceMs: 1_000,
          loadConfig: async () => ({ config: { ...DEFAULT_GOAL_CONFIG, ...opts.config }, notes: [] }),
          ...opts.deps,
        });
        opts.extra?.(pi);
      },
    ],
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: modelRuntime.getModel("fake", "scripted") as never,
    resourceLoader,
    sessionManager: opts.sessionManager ?? SessionManager.inMemory(cwd),
    settingsManager,
    tools: ["bash"],
  });
  const notices: string[] = [];
  let status: string | undefined;
  const ui = {
    notify: (message: string) => notices.push(message),
    setStatus: (key: string, value: string | undefined) => {
      if (key === "goal") status = value;
    },
  };
  const errors: string[] = [];
  await session.bindExtensions({
    mode: opts.mode ?? "rpc",
    uiContext: ui as never,
    onError: ({ error }) => {
      if (!opts.expectedError?.test(error)) errors.push(error);
    },
  });
  const store = new GoalStore(cwd, session.sessionManager.getSessionId());
  const record = async () => {
    const loaded = await store.load();
    if (loaded.kind !== "ok") throw new Error(`no goal on disk: ${loaded.kind}`);
    return loaded.record;
  };
  const until = async (what: string, done: () => boolean | Promise<boolean>) => {
    // Generous: a busy CI disk can take seconds for each goal write.
    const deadline = Date.now() + 60_000;
    while (!(await done())) {
      if (Date.now() > deadline)
        throw new Error(`timed out waiting for ${what}; notices: ${JSON.stringify(notices)}; errors: ${errors}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  return {
    cwd,
    session,
    model,
    goalMode: () => goalMode as GoalMode,
    notices,
    status: () => status,
    prompts: () => model.turns.filter((turn) => !isEvaluator(turn)).map((turn) => turn.user),
    evaluations: () => model.turns.filter(isEvaluator),
    record,
    until,
    stopped: async () => {
      // The status line changes after the file, together with the notice.
      const reported = () => !status?.startsWith("goal: turn");
      await until("the goal to stop", async () => session.isIdle && reported() && (await record()).state !== "active");
      return record();
    },
    close: async () => {
      // As Pi does: it aborts a running turn before it leaves the session.
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      await model.close();
      await removeTree(root);
      if (errors.length > 0) throw new Error(`extension errors: ${errors.join("; ")}`);
    },
  };
}
