/**
 * Delivery gate configuration (docs/usage.md, "Delivery gate").
 *
 *   PI_DELIVERY_GATE         off | audit_only (default) | guide  ("enforce" is an alias of guide)
 *   PI_DELIVERY_MAX_ROUNDS   completion-gate re-prompts per user turn (default 3)
 *   PI_DELIVERY_LOG          JSONL decision log (default ~/.pi/pi-engineering/delivery-gate.jsonl)
 *
 * Nothing is ever blocked: the goal is autonomous work done right. guide attaches a
 * one-line correction to the result of a risky tool call, and sends the agent back to
 * work, with the next steps, when it says "done" before the build, the local tests and
 * (when pushed) CI have passed after its last change. audit_only only records what
 * guide would have said and shows the operator a one-line notice.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export type DeliveryGateMode = "off" | "audit_only" | "guide";

export interface DeliveryGateConfig {
  mode: DeliveryGateMode;
  maxRounds: number;
  logPath: string;
}

export function deliveryGateFromEnv(env: NodeJS.ProcessEnv = process.env): DeliveryGateConfig {
  const raw = (env.PI_DELIVERY_GATE ?? "audit_only").trim().toLowerCase();
  // Unset or empty means the rollout default; any other unrecognised value guides,
  // because a typo must not silently switch guidance off (same rule as PI_TASK_DISCIPLINE).
  const mode: DeliveryGateMode =
    raw === "" || raw === "audit_only" || raw === "audit"
      ? "audit_only"
      : raw === "off" || raw === "0" || raw === "false"
        ? "off"
        : "guide";
  const rounds = Number.parseInt(env.PI_DELIVERY_MAX_ROUNDS ?? "", 10);
  return {
    mode,
    maxRounds: Number.isFinite(rounds) && rounds >= 0 ? rounds : 3,
    logPath: env.PI_DELIVERY_LOG ?? join(homedir(), ".pi", "pi-engineering", "delivery-gate.jsonl"),
  };
}
