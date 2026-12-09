/**
 * Delivery gate configuration (docs/usage.md, "Delivery gate").
 *
 *   PI_DELIVERY_GATE         off | audit_only (default) | enforce
 *   PI_DELIVERY_MAX_ROUNDS   completion-gate re-prompts per user turn (default 3)
 *   PI_DELIVERY_LOG          JSONL decision log (default ~/.pi/pi-engineering/delivery-gate.jsonl)
 *
 * audit_only records what the gate WOULD block or re-prompt and shows the operator
 * a one-line notice; the agent is never stopped. enforce blocks guarded tool calls and
 * sends the agent back to work when it claims completion without fresh evidence.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export type DeliveryGateMode = "off" | "audit_only" | "enforce";

export interface DeliveryGateConfig {
  mode: DeliveryGateMode;
  maxRounds: number;
  logPath: string;
}

export function deliveryGateFromEnv(env: NodeJS.ProcessEnv = process.env): DeliveryGateConfig {
  const raw = (env.PI_DELIVERY_GATE ?? "audit_only").trim().toLowerCase();
  // Unset or empty means the rollout default; any other unrecognised value enforces,
  // because a typo must not weaken enforcement (same rule as PI_TASK_DISCIPLINE).
  const mode: DeliveryGateMode =
    raw === "" || raw === "audit_only" || raw === "audit"
      ? "audit_only"
      : raw === "off" || raw === "0" || raw === "false"
        ? "off"
        : "enforce";
  const rounds = Number.parseInt(env.PI_DELIVERY_MAX_ROUNDS ?? "", 10);
  return {
    mode,
    maxRounds: Number.isFinite(rounds) && rounds >= 0 ? rounds : 3,
    logPath: env.PI_DELIVERY_LOG ?? join(homedir(), ".pi", "pi-engineering", "delivery-gate.jsonl"),
  };
}
