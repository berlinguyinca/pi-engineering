import type { ModelRef } from "../lifecycle/types.ts";

export interface ModelRoute extends ModelRef {
  /** Operator-visible notice when policy had to degrade model separation. */
  warning?: string;
  /** The mission's operator pin (Pi `/model`) placed this role. */
  operatorPin?: boolean;
  /** The operator pin ("provider/id") not used for this role, if any. */
  pinRefused?: string;
  /** Operator-visible reason the pin could not place this role. */
  pinNotice?: string;
  /** How the router related to the mission's pin for this placement (recorded as a routing decision). */
  pinOutcome?: "pin_honoured" | "pin_refused" | "pin_excluded_held" | "pin_excluded_rerouted";
  /** The router's refusal text when `pinOutcome` is pin_refused. */
  pinRefusal?: string;
  /** Why this role was placed from the model registry instead of by routing. */
  registryNotice?: string;
}

export interface RouteModelOptions {
  /** Models not to place the role on (already tried, or that produced the work). */
  exclude?: ModelRef[];
  /**
   * Choosing a replacement after the model was found gone. Only then is a
   * worker role the router has no native role for (investigator, scout, ...)
   * mapped onto one; its first attempt stays on the executor default.
   */
  replacement?: boolean;
  /** The mission being dispatched: its operator pin, if any, places the role. */
  missionId?: string;
  /**
   * The task's required model ("provider/id") from its execution requirements
   * (P3). Wins over role pins and ranking, but below the operator's live pin;
   * an unserviceable requirement degrades to normal routing, never fails.
   */
  taskOverride?: string;
  /** Hard capability requirements from the task's execution requirements (P3). */
  extraRequires?: string[];
}

/** Resolve a worker role to a model placement, or undefined for the executor default. */
export type RouteModel = (role: string, opts?: RouteModelOptions) => Promise<ModelRoute | undefined>;
