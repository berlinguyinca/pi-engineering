/**
 * Operator model pin: planner/worker runs honour an explicit model switch.
 *
 * When the operator changes the session model (Pi `/model`, model cycling), that choice becomes this session's operator
 * pin, and its runs adopt it at their next worker dispatch, never mid-stream.
 *
 * The session choice is tri-state: no opinion (fresh session), a pin, or an explicit `auto` (cleared: routing goes back
 * to role pins and the capability router).
 *
 * State lives on `globalThis`, keyed by runtime session id, so an in-process reload keeps the operator's choice and
 * another session never sees it.
 *
 * Automatic fallback switching of the INTERACTIVE model is unrelated and stays off by default; a switch made by that
 * fallback is not an operator choice.
 */

import type { OperatorModelPin } from "../core/workTypes.ts";
import { type ModelRef, modelKey } from "../lifecycle/types.ts";

export type { OperatorModelPin };

/** The session's explicit choice; absent means "no opinion". */
export type SessionModelChoice = { kind: "pin"; pin: OperatorModelPin } | { kind: "auto"; set_at: string };

interface SessionPinState {
  choice?: SessionModelChoice;
  /** The model the session started on: switching back to it clears the pin. */
  baseline?: ModelRef;
}

const KEY = Symbol.for("pi-engineering.operator-model-pin.v1");

function sessions(): Map<string, SessionPinState> {
  const holder = globalThis as unknown as Record<symbol, Map<string, SessionPinState> | undefined>;
  holder[KEY] ??= new Map();
  return holder[KEY]!;
}

function stateFor(sessionId: string): SessionPinState {
  const all = sessions();
  let state = all.get(sessionId);
  if (!state) {
    state = {};
    all.set(sessionId, state);
  }
  return state;
}

const sameModel = (a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean =>
  !!a && !!b && modelKey(a) === modelKey(b);

export function sessionModelChoice(sessionId: string): SessionModelChoice | undefined {
  return sessions().get(sessionId)?.choice;
}

/** Pin `model` for this session's planner/worker runs. */
export function setOperatorModelPin(sessionId: string, model: ModelRef, now: Date = new Date()): SessionModelChoice {
  const choice: SessionModelChoice = {
    kind: "pin",
    pin: { provider: model.provider, id: model.id, set_at: now.toISOString() },
  };
  stateFor(sessionId).choice = choice;
  return choice;
}

/** Explicitly return this session's runs to automatic routing. */
export function clearOperatorModelPin(sessionId: string, now: Date = new Date()): SessionModelChoice {
  const choice: SessionModelChoice = { kind: "auto", set_at: now.toISOString() };
  stateFor(sessionId).choice = choice;
  return choice;
}

/**
 * A new Pi session starts with no opinion. `model` is what it starts on; a
 * later switch back to it clears the pin.
 */
export function resetSessionModelChoice(sessionId: string, model?: ModelRef): void {
  sessions().set(sessionId, model ? { baseline: { ...model } } : {});
}

export type ModelSelectOutcome =
  | { action: "pinned"; pin: OperatorModelPin }
  | { action: "cleared"; reason: string }
  | { action: "ignored"; reason: string };

/**
 * Interpret a Pi `model_select`. Only an operator's switch ("set"/"cycle")
 * counts; restoring a saved session or our own automatic fallback does not.
 * Switching back to the model the session started on clears the pin.
 */
export function onOperatorModelSelect(
  sessionId: string,
  event: { model?: ModelRef; source?: string; automatic?: boolean },
  now: Date = new Date(),
): ModelSelectOutcome {
  if (!event.model) return { action: "ignored", reason: "no model" };
  if (event.automatic) return { action: "ignored", reason: "automatic fallback switch" };
  if (event.source !== "set" && event.source !== "cycle") {
    return { action: "ignored", reason: `source ${event.source ?? "unknown"}` };
  }
  const state = stateFor(sessionId);
  if (sameModel(state.baseline, event.model)) {
    if (state.choice?.kind !== "pin") return { action: "ignored", reason: "already on the session's own model" };
    clearOperatorModelPin(sessionId, now);
    return { action: "cleared", reason: `switched back to ${modelKey(event.model)}` };
  }
  const choice = setOperatorModelPin(sessionId, event.model, now);
  return { action: "pinned", pin: (choice as { kind: "pin"; pin: OperatorModelPin }).pin };
}

/** "model: gw/x (operator pin)" or "model: auto (role pins / capability router)". */
export function describeModelChoice(choice: SessionModelChoice | undefined): string {
  if (choice?.kind === "pin") return `model: ${modelKey(choice.pin)} (operator pin)`;
  if (choice?.kind === "auto") return "model: auto (role pins / capability router; operator pin cleared)";
  return "model: auto (role pins / capability router)";
}
