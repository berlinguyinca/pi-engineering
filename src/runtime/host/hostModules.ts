/**
 * Packages a bundled runtime (src/update/runtimeBundle.ts) takes from the Host
 * instead of loading again. They are Pi's own modules: the Host already has
 * them, resolved by Pi's loader, and a second copy costs about half a second
 * per session start and is a different SDK instance from the one Pi runs.
 *
 * A bundle reads them from `globalThis`, by the versioned key below, because
 * it is imported by Node itself, outside Pi's loader and its aliases.
 */

export const HOST_MODULES_KEY = "pi-engineering.host-modules.v1";

const LOADERS: Record<string, () => Promise<unknown>> = {
  "@earendil-works/pi-coding-agent": () => import("@earendil-works/pi-coding-agent"),
  "@earendil-works/pi-agent-core": () => import("@earendil-works/pi-agent-core"),
  "@earendil-works/pi-ai": () => import("@earendil-works/pi-ai"),
  "@earendil-works/pi-ai/compat": () => import("@earendil-works/pi-ai/compat"),
  "@earendil-works/pi-tui": () => import("@earendil-works/pi-tui"),
  typebox: () => import("typebox"),
  "typebox/value": () => import("typebox/value"),
};

export const HOST_MODULES: readonly string[] = Object.keys(LOADERS);

let published: Promise<void> | undefined;

/** Load the shared packages and publish them for a bundle to pick up. */
export function publishHostModules(): Promise<void> {
  published ??= (async () => {
    const modules: Record<string, unknown> = {};
    await Promise.all(
      Object.entries(LOADERS).map(async ([name, load]) => {
        modules[name] = await load();
      }),
    );
    (globalThis as Record<symbol, unknown>)[Symbol.for(HOST_MODULES_KEY)] = modules;
  })();
  return published;
}
