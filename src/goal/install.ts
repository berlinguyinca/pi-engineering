/**
 * `/goal`: keep the interactive session working until a condition holds.
 * The only goal file that touches Pi; docs/specs/2026-12-24-goal-mode-design.md.
 *
 * Pi holds back every prompt and command while an `agent_settled` handler runs.
 * So the evaluation, which may take minutes, runs outside the handler. Only
 * print and JSON mode wait for it, because Pi exits there once a run is done.
 */
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ToolCallNormalizer, fnv1a64 } from "../aps/fingerprint.ts";
import { redactSecrets } from "../platform/redact.ts";
import { DEFAULT_GOAL_CONFIG, type GoalConfig } from "./config.ts";
import {
  MAX_REASON_CHARS,
  type SettleFacts,
  type TurnObservation,
  addTokens,
  applyTurn,
  continuationMessage,
  failingChecks,
  newGoal,
  onSettled,
  pauseGoal,
  resumeGoal,
  startMessage,
} from "./decide.ts";
import { type EvaluatorCall, evaluateGoal, reportedTokens } from "./evaluator.ts";
import { type CheckRunner, sessionEvidence, treeFingerprint } from "./observe.ts";
import { GOAL_USAGE, parseGoalCommand } from "./parse.ts";
import { type ClaimResult, GoalStore } from "./store.ts";
import type { GoalRecord, PauseReason } from "./types.ts";

export interface GoalDependencies {
  /** Where the goal file lives for a session started in `cwd`. */
  repoRoot(cwd: string): string;
  /** Where the checks run and the working tree is compared. */
  workspace(cwd: string): string;
  runChecks: CheckRunner;
  loadConfig(): Promise<{ config: GoalConfig; notes: string[] }>;
  /** The key that seals goal files, kept outside the workspace. */
  sealKey(): Promise<string>;
  /** How long a sent message may take to start a turn. */
  startGraceMs?: number;
}

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

export interface GoalMode {
  /** Wrap a command that works while the session is idle: the goal is evaluated when it ends. */
  duringCommand(handler: CommandHandler): CommandHandler;
  /** A guard is about to abort the current turn; without this it would look like the operator's Esc. */
  turnFailed(why: string): void;
}

const PAUSED: Record<PauseReason, string> = {
  operator: "paused",
  interrupted: "you interrupted the turn",
  no_progress: "the last turns made no progress",
  max_turns: "the turn limit is reached",
  max_tokens: "the token limit is reached",
  evaluator_error: "the goal could not be evaluated",
  inference_error: "the turn failed",
  owned_elsewhere: "another Pi process runs this goal",
  changed_outside: "its file was changed by something other than goal mode",
};

const IDLE_POLL_MS = 100;
const START_GRACE_MS = 15_000;
/** Headless: how long the session may sit idle before `/goal` returns although the goal is still active. */
const HEADLESS_IDLE_MS = 60_000;
/**
 * Pi aborts a running turn itself before it quits, switches the session or runs
 * a manual compaction, and reports that like Esc. What follows an abort this
 * closely was not typed after it. Quitting gets longer, because a wrong guess
 * is harmless there: a resumed session waits for the operator anyway.
 */
const ABORT_BY_QUIT_MS = 2_000;
const ABORT_BY_COMPACTION_MS = 500;

/**
 * The goal whose evaluation a hot reload cut off. No further settle would come
 * to restart it, so the next generation, in the same process, picks it up.
 */
const CUT_OFF = Symbol.for("pi-engineering.goal-cut-off.v1");
const shared = globalThis as unknown as Record<symbol, string | undefined>;

const headless = (ctx: ExtensionContext): boolean => ctx.mode === "print" || ctx.mode === "json";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function installGoalMode(pi: ExtensionAPI, deps: GoalDependencies): GoalMode {
  let store: GoalStore | undefined;
  let record: GoalRecord | undefined;
  /** Set while another process holds this session's goal. */
  let elsewhere: { record: GoalRecord; takeover: boolean } | undefined;
  let fileError: string | undefined;
  let config: GoalConfig = DEFAULT_GOAL_CONFIG;
  let writes: Promise<unknown> = Promise.resolve();

  /** The evaluation that is running, if any. Aborting it discards its result. */
  let evaluation: AbortController | undefined;
  let outcome: "completed" | "aborted" | "error" | undefined;
  let usage: { role: string }[] = [];
  let newToolCall = false;
  let seenCalls = new Set<string>();
  const normalizer = new ToolCallNormalizer();
  let commandsRunning = 0;
  /** A run settled while a command such as /engineer was running. */
  let owed = false;
  let unknownUsageTold = false;
  /** Why the current run failed, when the model or a guard ended it. */
  let failure: string | undefined;
  /** When an abort last paused the goal, and the goal as it was. */
  let interrupted: { at: number; record: GoalRecord } | undefined;
  /** A message that waits for the session to become idle, or for its turn to start. */
  let outgoing: { goalId: string; sent: boolean } | undefined;
  let running = false;
  let shownStatus: string | undefined;

  const say = (ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info") => {
    // Print and JSON mode have no notifications; stdout belongs to the answer.
    if (headless(ctx)) console.error(`[goal] ${text}`);
    else ctx.ui.notify(text, level);
  };

  const showStatus = (ctx: ExtensionContext) => {
    const text =
      record?.state === "active"
        ? `goal: turn ${record.turns}${evaluation ? ", checking" : ""}`
        : record?.state === "paused"
          ? `goal: paused (${record.pause_reason ?? "operator"})`
          : elsewhere
            ? "goal: paused (owned_elsewhere)"
            : undefined;
    if (text === shownStatus) return;
    shownStatus = text;
    ctx.ui.setStatus("goal", text);
  };

  const cancelEvaluation = () => {
    evaluation?.abort();
    evaluation = undefined;
  };

  const forgetTurn = () => {
    outgoing = undefined;
    interrupted = undefined;
    failure = undefined;
    outcome = undefined;
    usage = [];
    newToolCall = false;
    seenCalls = new Set();
    owed = false;
    unknownUsageTold = false;
  };

  /**
   * Make `next` the current record at once, then write it. Writes keep their
   * order. False when the goal on disk is no longer this process's.
   */
  const commit = async (next: GoalRecord): Promise<boolean> => {
    record = next;
    const target = store;
    if (!target) return false;
    const write = writes.then(() => target.save(next));
    writes = write.catch(() => {});
    if (await write) return true;
    if (record?.goal_id === next.goal_id && store === target) record = undefined;
    return false;
  };

  const accept = (claim: ClaimResult) => {
    record = claim.kind === "owned" ? claim.record : undefined;
    elsewhere = claim.kind === "elsewhere" ? { record: claim.record, takeover: claim.takeover } : undefined;
    fileError = claim.kind === "unreadable" ? claim.error : undefined;
  };

  const pause = async (ctx: ExtensionContext, from: GoalRecord, reason: PauseReason) => {
    const saved = await commit(pauseGoal(from, reason));
    showStatus(ctx);
    if (!saved) return;
    const capped = reason === "max_turns" || reason === "max_tokens";
    const detail = from.last_reason && reason !== "operator" ? `\nLast result: ${from.last_reason}` : "";
    say(
      ctx,
      `Goal paused after turn ${from.turns}: ${PAUSED[reason]}.${detail}\n${
        capped ? "Set a new goal with a higher limit to go on." : "/goal resume continues it, /goal clear removes it."
      }`,
      reason === "operator" ? "info" : "warning",
    );
  };

  /**
   * Send `text` for the current goal once the session is idle: a queued message
   * could not be withdrawn when the goal is cleared, and Pi refuses one during a
   * compaction. Pause when no turn comes of it. Never rejects.
   */
  const deliver = async (ctx: ExtensionContext, goalId: string, text: string): Promise<void> => {
    const mine = { goalId, sent: false };
    outgoing = mine;
    try {
      while (!ctx.isIdle()) {
        await sleep(IDLE_POLL_MS);
        if (outgoing !== mine) return;
      }
      usage = [];
      mine.sent = true;
      pi.sendUserMessage(text, { deliverAs: "followUp" });
      let idleSince = Date.now();
      while (Date.now() - idleSince < (deps.startGraceMs ?? START_GRACE_MS)) {
        await sleep(IDLE_POLL_MS);
        // `agent_start` clears it; so does whatever stops or replaces the goal.
        if (outgoing !== mine) return;
        if (!ctx.isIdle()) idleSince = Date.now();
      }
      outgoing = undefined;
      if (record?.goal_id === goalId && record.state === "active")
        await pause(
          ctx,
          { ...record, last_reason: "Pi did not start the turn; see its error message" },
          "inference_error",
        );
    } catch (error) {
      if (outgoing === mine) outgoing = undefined;
      if (store) console.error(`[pi-engineering] goal: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /** The goal as it was before an abort paused it no longer than `withinMs` ago, if nothing changed it since. */
  const cutOffTurn = (withinMs: number): GoalRecord | undefined => {
    if (!interrupted || Date.now() - interrupted.at > withinMs) return undefined;
    const same = record?.goal_id === interrupted.record.goal_id && record.pause_reason === "interrupted";
    return same ? interrupted.record : undefined;
  };

  const evaluatorCall = (ctx: ExtensionContext): EvaluatorCall => {
    const wanted = config.evaluatorModel;
    return async (request, signal) => {
      const slash = wanted.indexOf("/");
      const model = wanted ? ctx.modelRegistry.find(wanted.slice(0, slash), wanted.slice(slash + 1)) : ctx.model;
      if (!model) throw new Error(wanted ? `evaluator model ${wanted} is not available` : "no model is selected");
      return ctx.modelRegistry
        .streamSimple(
          model,
          {
            systemPrompt: request.systemPrompt,
            messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
          },
          { signal },
        )
        .result();
    };
  };

  const observe = async (ctx: ExtensionContext, goal: GoalRecord, signal: AbortSignal): Promise<TurnObservation> => {
    const cwd = deps.workspace(ctx.cwd);
    const evidence = sessionEvidence(ctx.sessionManager.getBranch());
    const call = evaluatorCall(ctx);
    const tree = await treeFingerprint(cwd, signal);
    signal.throwIfAborted();
    const checks = await deps.runChecks(cwd, goal.checks, signal);
    signal.throwIfAborted();
    if (failingChecks(checks).length > 0) return { checks, tree, newToolCall };
    const judged = await evaluateGoal({ condition: goal.condition, checks, ...evidence }, call, { signal });
    signal.throwIfAborted();
    if (record?.goal_id === goal.goal_id) record = addTokens(record, judged.tokens);
    return { checks, evaluation: judged.evaluation, tree, newToolCall };
  };

  /** Judge the goal and act on the result. Never rejects. */
  const evaluate = async (ctx: ExtensionContext): Promise<void> => {
    const goal = record;
    const target = store;
    if (!goal || !target) return;
    const run = new AbortController();
    evaluation = run;
    const { signal } = run;
    try {
      showStatus(ctx);
      const turn = await observe(ctx, goal, signal);
      // Whatever cleared, paused or replaced the goal meanwhile wins.
      if (record?.goal_id !== goal.goal_id || record.state !== "active") return;
      const applied = applyTurn(record, turn, config.noProgressTurns);
      if (applied.action.do === "continue") {
        // An operator prompt still on its way in, or a compaction, goes first. A
        // prompt aborts this evaluation when its run starts.
        while (!ctx.isIdle()) {
          await sleep(IDLE_POLL_MS);
          signal.throwIfAborted();
        }
      }
      newToolCall = false;
      if (applied.action.do === "pause") return await pause(ctx, applied.record, applied.action.reason);
      const saved = await commit(applied.record);
      if (applied.action.do === "continue" && signal.aborted) {
        // A prompt came first, so the turn just counted does not start.
        if (record === applied.record) record = { ...record, turns: goal.turns };
        return;
      }
      if (saved && record !== applied.record) return; // cleared or replaced while it was written
      if (evaluation === run) evaluation = undefined;
      showStatus(ctx);
      if (!saved) return say(ctx, "The goal was changed by another Pi process; this one stopped.", "warning");
      if (applied.action.do === "continue") {
        void deliver(ctx, goal.goal_id, continuationMessage(applied.record, applied.action.reason));
        return;
      }
      const turns = applied.record.turns === 1 ? "1 turn" : `${applied.record.turns} turns`;
      const why = applied.record.last_reason ? `\n${applied.record.last_reason}` : "";
      if (applied.record.state === "impossible") say(ctx, `Goal stopped: it cannot be achieved.${why}`, "warning");
      else if (applied.record.proof === "verified") say(ctx, `Goal met after ${turns}, verified by its checks.${why}`);
      else say(ctx, `Goal met after ${turns}, as judged by a model; no check proved it.${why}`);
    } catch (error) {
      if (signal.aborted) return;
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      try {
        if (record?.goal_id === goal.goal_id)
          await pause(ctx, { ...record, last_reason: message.slice(0, MAX_REASON_CHARS) }, "evaluator_error");
      } catch (second) {
        console.error(`[pi-engineering] goal: ${second instanceof Error ? second.message : String(second)}`);
      }
    } finally {
      if (evaluation === run) evaluation = undefined;
    }
  };

  const startEvaluation = async (ctx: ExtensionContext): Promise<void> => {
    owed = false;
    const work = evaluate(ctx);
    if (headless(ctx)) await work;
  };

  // Session start waits for this, so it reads two small files and starts no process
  // unless there is a goal.
  pi.on("session_start", async (event, ctx) => {
    const cutOff = shared[CUT_OFF];
    delete shared[CUT_OFF];
    cancelEvaluation();
    forgetTurn();
    store = undefined;
    accept({ kind: "none" });
    // A goal belongs to a session; a host without one has no goal mode.
    const sessionId = ctx.sessionManager?.getSessionId?.();
    if (!sessionId || !ctx.cwd) return;
    try {
      const loaded = await deps.loadConfig();
      config = loaded.config;
      for (const note of loaded.notes) say(ctx, note, "warning");
      store = new GoalStore(deps.repoRoot(ctx.cwd), sessionId, { key: await deps.sealKey() });
      accept(await store.claim());
    } catch (error) {
      say(ctx, `Goal mode is not available: ${error instanceof Error ? error.message : String(error)}`, "warning");
      return;
    }
    showStatus(ctx);
    if (fileError) say(ctx, `The goal file ${store.path} was left alone and is not used: ${fileError}.`, "warning");
    if (elsewhere) say(ctx, "This session's goal is run by another Pi process, so this one does not continue it.");
    if (event.reason === "reload" && record?.state === "active") {
      if (record.goal_id !== cutOff || !ctx.isIdle()) return;
      // What the turn called is not known here any more; give it the benefit of the doubt.
      newToolCall = true;
      return startEvaluation(ctx);
    }
    if (record?.state === "active")
      say(
        ctx,
        `Goal restored at turn ${record.turns}: ${record.condition}\nIt goes on after your next prompt, or with /goal resume.`,
      );
    if (record?.state === "paused" && record.pause_reason === "changed_outside")
      say(
        ctx,
        `The goal is paused because ${PAUSED.changed_outside}. /goal resume accepts it as it is now:\n${describe()}`,
        "warning",
      );
    else if (record?.state === "paused") say(ctx, `Goal paused (${record.pause_reason}): ${record.condition}`);
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (event.reason === "reload" && record?.state === "active" && (evaluation || owed || outgoing))
      shared[CUT_OFF] = record.goal_id;
    cancelEvaluation();
    outgoing = undefined;
    // Pi aborted the turn in order to leave; the goal itself goes on when the session is resumed.
    const cut = event.reason === "reload" ? undefined : cutOffTurn(ABORT_BY_QUIT_MS);
    if (cut) await commit(cut);
    interrupted = undefined;
    const leaving = store;
    store = undefined;
    accept({ kind: "none" });
    showStatus(ctx);
    await writes;
    // A reload keeps the goal in this process; leaving the session frees it for another.
    if (event.reason !== "reload") await leaving?.release().catch(() => {});
  });

  // Pi aborted the turn to compact at the operator's request. The goal goes on afterwards.
  pi.on("session_before_compact", async (event, ctx) => {
    const cut = event.reason === "manual" ? cutOffTurn(ABORT_BY_COMPACTION_MS) : undefined;
    interrupted = undefined;
    if (!cut) return;
    if (!(await commit(cut))) return;
    showStatus(ctx);
    say(ctx, "The goal goes on after the compaction.");
    void deliver(ctx, cut.goal_id, continuationMessage(cut, "The last turn was cut off by a compaction."));
  });

  pi.on("agent_start", () => {
    running = true;
    outcome = undefined;
    failure = undefined;
    interrupted = undefined;
    // A message still waiting for idle stays: this run is another one.
    if (outgoing?.sent) outgoing = undefined;
    // The goal is evaluated when this run settles.
    cancelEvaluation();
  });

  // Only records: Esc cannot interrupt work done here.
  pi.on("agent_before_settle", (event) => {
    outcome = event.outcome;
  });

  pi.on("message_end", (event) => {
    if (record?.state !== "active" || event.message.role !== "assistant") return;
    usage.push(event.message);
    if (event.message.stopReason === "error")
      failure = redactSecrets(event.message.errorMessage ?? "the model request failed").slice(0, MAX_REASON_CHARS);
    else if (event.message.stopReason !== "aborted") failure = undefined;
  });

  pi.on("tool_execution_start", (event) => {
    if (record?.state !== "active") return;
    const call = normalizer.normalize({ name: event.toolName, arguments: event.args ?? {} });
    const key = fnv1a64(JSON.stringify([event.toolName, call.arguments]));
    if (!seenCalls.has(key)) newToolCall = true;
    seenCalls.add(key);
  });

  pi.on("agent_settled", async (event, ctx) => {
    running = false;
    if (elsewhere && store) {
      // The other process may have ended since.
      accept(await store.claim());
      showStatus(ctx);
    }
    if (record?.state !== "active") return;
    const facts: SettleFacts = {
      aborted: event.aborted,
      outcome,
      failed: failure !== undefined,
      evaluating: evaluation !== undefined,
      queuedInput: ctx.hasPendingMessages(),
      commandRunning: commandsRunning > 0,
    };
    const step = onSettled(record, facts);
    // The goal's own message still waits for this run to end: it was not the goal's turn.
    const foreign = outgoing !== undefined && step.do !== "pause";
    if (step.do === "pause") outgoing = undefined;
    const settled = addTokens(record, foreign ? null : reportedTokens(usage));
    usage = [];
    if (foreign) return;
    if (step.do === "pause") {
      const reason = step.reason === "inference_error" && failure ? { last_reason: failure } : {};
      await pause(ctx, { ...settled, ...reason }, step.reason);
      if (step.reason === "interrupted") interrupted = { at: Date.now(), record: settled };
      return;
    }
    // Saved at once: the evaluation may be cut off by leaving the session.
    if (!(await commit(settled)))
      return say(ctx, "The goal was changed by another Pi process; this one stopped.", "warning");
    if (record !== settled) return;
    if (record.max_tokens !== undefined && record.tokens === null && !unknownUsageTold) {
      unknownUsageTold = true;
      say(ctx, "This provider reports no token usage, so --max-tokens cannot be enforced.", "warning");
    }
    if (commandsRunning > 0) owed = true;
    // The command may have ended while the goal was saved.
    else if (onSettled(record, { ...facts, commandRunning: false }).do === "evaluate") return startEvaluation(ctx);
  });

  /** Headless: Pi exits when the command returns, so wait for the goal to stop. */
  const untilStopped = async (ctx: ExtensionContext) => {
    let idleSince = Date.now();
    // `evaluation` stays set until the result is saved, right before it is reported.
    while (record?.state === "active" || evaluation) {
      if (evaluation || !ctx.isIdle()) idleSince = Date.now();
      if (Date.now() - idleSince > HEADLESS_IDLE_MS)
        return say(ctx, "The goal is still active, but nothing works on it any more.", "warning");
      await sleep(IDLE_POLL_MS);
    }
    // A pause is reported after it is written.
    await writes;
    await sleep(IDLE_POLL_MS);
  };

  const describe = (): string => {
    const goal = record ?? elsewhere?.record;
    if (!goal || goal.state === "cleared")
      return fileError
        ? `The goal file cannot be used: ${fileError}.\n${GOAL_USAGE}`
        : `No goal is set.\n${GOAL_USAGE}`;
    const state = elsewhere
      ? `paused (owned_elsewhere): ${PAUSED.owned_elsewhere}`
      : goal.state === "paused" && goal.pause_reason
        ? `paused (${goal.pause_reason}): ${PAUSED[goal.pause_reason]}`
        : goal.state === "met"
          ? `met (${goal.proof})`
          : `${goal.state}${evaluation ? ", checking" : ""}`;
    const until = goal.state === "active" ? Date.now() : Date.parse(goal.updated_at);
    const minutes = Math.max(0, Math.round((until - Date.parse(goal.created_at)) / 60_000));
    const cap = (limit: number | undefined) => (limit === undefined ? "" : ` of ${limit}`);
    return [
      `Goal: ${goal.condition}`,
      `State: ${state}`,
      `Turns: ${goal.turns}${cap(goal.max_turns)} · tokens: ${goal.tokens ?? "unknown"}${cap(goal.max_tokens)} · elapsed: ${minutes} min`,
      ...goal.checks.map((command) => {
        const last = goal.last_checks.find((check) => check.command === command);
        const result = !last ? "not run yet" : last.exit_code === 0 ? "passed" : `failed (exit code ${last.exit_code})`;
        return `Check: ${command}: ${result}${last?.artifact_uri ? ` (${last.artifact_uri})` : ""}`;
      }),
      ...(goal.last_reason ? [`Last result: ${goal.last_reason}`] : []),
    ].join("\n");
  };

  const heldElsewhere = (ctx: ExtensionContext) =>
    say(
      ctx,
      elsewhere?.takeover
        ? "It cannot be told whether the Pi process that runs this goal still exists. /goal resume takes the goal over."
        : "Another Pi process runs this session's goal. Change it there.",
      "error",
    );

  const setGoal = async (
    ctx: ExtensionCommandContext,
    wanted: Extract<ReturnType<typeof parseGoalCommand>, { kind: "set" }>,
  ) => {
    const target = store;
    if (!target) return say(ctx, "Goal mode is not available in this session.", "error");
    const old = record;
    const replaced = old?.state === "active" || old?.state === "paused";
    // From here on the old goal is gone: its turn may settle while the new one is written.
    cancelEvaluation();
    forgetTurn();
    record = undefined;
    await writes;
    const now = new Date().toISOString();
    const wantedGoal = newGoal({
      goalId: randomUUID(),
      sessionId: ctx.sessionManager.getSessionId(),
      owner: target.instance,
      condition: wanted.condition,
      checks: wanted.checks,
      ...(wanted.maxTurns !== undefined ? { maxTurns: wanted.maxTurns } : {}),
      ...(wanted.maxTokens !== undefined ? { maxTokens: wanted.maxTokens } : {}),
      now,
    });
    let claim: ClaimResult;
    try {
      claim = await target.create(wantedGoal);
    } catch (error) {
      if (store === target) record = old;
      const kept = replaced ? " The previous goal is still set; /goal resume continues it." : "";
      return say(
        ctx,
        `The goal was not set: ${error instanceof Error ? error.message : String(error)}.${kept}`,
        "error",
      );
    }
    if (claim.kind === "elsewhere") {
      accept(claim);
      return heldElsewhere(ctx);
    }
    if (claim.kind !== "owned")
      return say(ctx, `The goal was not set: ${target.path} cannot be used. Move it away first.`, "error");
    accept(claim);
    showStatus(ctx);
    say(ctx, `${replaced ? "Goal replaced" : "Goal set"}: ${wanted.condition}`);
    void deliver(ctx, claim.record.goal_id, startMessage(claim.record));
    if (headless(ctx)) await untilStopped(ctx);
  };

  const resume = async (ctx: ExtensionCommandContext) => {
    if (elsewhere && store) {
      accept(await store.claim({ takeover: true }));
      if (elsewhere) return heldElsewhere(ctx);
    }
    if (!record) return say(ctx, "No goal is set.", "error");
    if (record.state === "active" && (running || evaluation || outgoing))
      return say(ctx, "The goal is already running.");
    const resumed = resumeGoal(record);
    if (!resumed.ok) return say(ctx, `The goal was not resumed: ${resumed.error}.`, "error");
    // A run that is already going is the goal's next turn.
    const next = resumed.record;
    const saved = await commit(next);
    showStatus(ctx);
    if (!saved) return say(ctx, "The goal was not resumed: its file has changed.", "error");
    say(ctx, `Goal resumed: ${next.condition}`);
    if (running) return;
    void deliver(ctx, next.goal_id, continuationMessage(next, next.last_reason ?? "Not evaluated yet."));
    if (headless(ctx)) await untilStopped(ctx);
  };

  pi.registerCommand("goal", {
    description:
      'Keep working until a goal is met: /goal [--check "<command>"]... [--max-turns N] [--max-tokens N] -- <condition>. /goal shows it; /goal pause | resume | clear.',
    getArgumentCompletions: (prefix: string) =>
      ["pause", "resume", "clear", "--check"]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const command = parseGoalCommand(args);
      if (command.kind === "invalid") return say(ctx, `${command.error}\n${GOAL_USAGE}`, "error");
      if (command.kind === "status") return say(ctx, describe());
      interrupted = undefined;
      if (command.kind === "set") return setGoal(ctx, command);
      if (command.kind === "resume") return resume(ctx);
      if (elsewhere) return heldElsewhere(ctx);
      if (!record || (record.state !== "active" && record.state !== "paused"))
        return say(ctx, "No goal is running.", "error");
      if (command.kind === "pause" && record.state === "paused") return say(ctx, describe());
      cancelEvaluation();
      outgoing = undefined;
      if (command.kind === "pause") return pause(ctx, record, "operator");
      const cleared = await commit({ ...record, state: "cleared" });
      showStatus(ctx);
      say(ctx, cleared ? "Goal cleared." : "The goal was changed by another Pi process.", cleared ? "info" : "error");
    },
  });

  return {
    turnFailed: (why) => {
      failure = why;
    },
    duringCommand: (handler) => async (args, ctx) => {
      commandsRunning++;
      if (evaluation) {
        cancelEvaluation();
        owed = true;
      }
      try {
        await handler(args, ctx);
      } finally {
        commandsRunning--;
        try {
          if (commandsRunning === 0 && owed && record?.state === "active" && !evaluation && ctx.isIdle())
            await startEvaluation(ctx);
        } catch {
          // The command replaced the session; the new one restores its own goal.
        }
      }
    },
  };
}
