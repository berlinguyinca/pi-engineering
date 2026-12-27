import type { MaintenanceOutcome, MaintenanceRequest, RuntimeDescription } from "./maintenance.ts";

interface HostControl {
  describe(): Promise<RuntimeDescription>;
  reload(options: { expectedCommit: string; sourceRoot?: string; timeoutMs?: number }): Promise<{
    ok: boolean;
    commit: string | null;
    generation: number | null;
    error?: string;
  }>;
}

interface RuntimeControl {
  endMaintenance?(): void;
  prepareForMaintenance?(options: { timeoutMs: number }): Promise<{ status: string; reason?: string }>;
}

export interface MaintenanceDependencies {
  getHost: () => HostControl | undefined;
  getRuntime: () => Promise<RuntimeControl | null>;
}

/** Control is executed directly by the runtime, never translated to model prompts. */
export function maintenanceHandler(
  deps: MaintenanceDependencies,
): (request: MaintenanceRequest) => Promise<MaintenanceOutcome> {
  return async (request) => {
    const host = deps.getHost();
    if (!host) throw new Error("host_maintenance_unavailable_bootstrap_required");
    if (request.action === "describe") return { status: "succeeded", result: { ...(await host.describe()) } };
    if (request.action === "reload") {
      const previous = await deps.getRuntime();
      let result: Awaited<ReturnType<HostControl["reload"]>>;
      try {
        result = await host.reload({
          expectedCommit: request.expectedCommit!,
          ...(request.sourceRoot ? { sourceRoot: request.sourceRoot } : {}),
          timeoutMs: request.timeoutMs ?? 30_000,
        });
      } catch (error) {
        previous?.endMaintenance?.();
        throw error;
      }
      if (!result.ok || result.commit !== request.expectedCommit) {
        previous?.endMaintenance?.();
        return { status: "failed", result: { ...result }, error: result.error ?? "activation_not_verified" };
      }
      return { status: "succeeded", result: { ...result } };
    }
    if (request.action === "prepare") {
      const runtime = await deps.getRuntime();
      if (!runtime?.prepareForMaintenance)
        return { status: "skipped", result: { status: "busy", reason: "runtime_not_ready" } };
      let result: { status: string; reason?: string };
      try {
        result = await runtime.prepareForMaintenance({ timeoutMs: request.timeoutMs ?? 30_000 });
      } catch (error) {
        runtime.endMaintenance?.();
        throw error;
      }
      if (result.status !== "ready") runtime.endMaintenance?.();
      return { status: result.status === "ready" ? "succeeded" : "skipped", result: { ...result } };
    }
    // `resume` names a mission, and no session has one any more.
    if (request.action === "resume") throw new Error("mission_not_owned_by_session");
    throw new Error("unsupported_maintenance_action");
  };
}
