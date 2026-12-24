/**
 * One-file build of an installed runtime.
 *
 * A generation is imported from a new directory every time (loader.ts), so
 * Node resolves, reads and links about 500 source files on each session start.
 * An installed version never changes, so that work is done once, when the
 * version is staged: the result sits in the version's directory, travels with
 * its snapshots, and the loader imports it in place of the sources.
 *
 * The sources stay authoritative. Workers and scripts still run from them, and
 * a version without a bundle, or whose bundle does not import, loads from them.
 */

import { readFile, rename, rm } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { Plugin } from "esbuild";
import { DEFAULT_BUNDLE_ENTRY, RUNTIME_BUNDLE } from "../runtime/host/bundleFile.ts";
import { HOST_MODULES, HOST_MODULES_KEY } from "../runtime/host/hostModules.ts";
import type { ValidationStep } from "./validate.ts";

const ROOT = "__piEngineeringRoot";
const SOURCE_URL = "__piEngineeringSourceUrl";

/** Each source keeps its own `import.meta.url`: it locates scripts and assets relative to itself. */
function sourceUrls(root: string): Plugin {
  return {
    name: "source-urls",
    setup(build) {
      build.onLoad({ filter: /\.ts$/ }, async (args) => {
        const contents = await readFile(args.path, "utf8");
        if (!contents.includes("import.meta.url")) return undefined;
        const path = relative(root, args.path).split(sep).map(encodeURIComponent).join("/");
        // On the first line, so that line numbers hold; a script's `#!` line gives way to it.
        const url = `const ${SOURCE_URL} = new URL(${JSON.stringify(path)}, ${ROOT}).href;`;
        return { contents: url + contents.replace(/^#!.*/, ""), loader: "ts" };
      });
    },
  };
}

/** Pi's packages come from the Host (hostModules.ts). */
const hostModules: Plugin = {
  name: "host-modules",
  setup(build) {
    const shared = new Set(HOST_MODULES);
    build.onResolve({ filter: /^[@a-z]/ }, (args) =>
      shared.has(args.path) ? { path: args.path, namespace: "pi-host" } : undefined,
    );
    build.onLoad({ filter: /.*/, namespace: "pi-host" }, (args) => {
      const name = JSON.stringify(args.path);
      return {
        contents: `const m = globalThis[Symbol.for(${JSON.stringify(HOST_MODULES_KEY)})]?.[${name}];
if (!m) throw new Error("the runtime host does not provide " + ${name});
module.exports = m;`,
        loader: "js",
      };
    });
  },
};

/** Build `<dir>/<RUNTIME_BUNDLE>`. Throws when it cannot; nothing is left behind. */
export async function buildRuntimeBundle(dir: string): Promise<void> {
  const { build } = await import("esbuild");
  const staged = join(dir, `${RUNTIME_BUNDLE}.${process.pid}.tmp`);
  try {
    await build({
      absWorkingDir: dir,
      entryPoints: [DEFAULT_BUNDLE_ENTRY],
      outfile: staged,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      define: { "import.meta.url": SOURCE_URL },
      // Class and function names reach error messages and telemetry.
      keepNames: true,
      // Resolved from the snapshot's node_modules, on first use.
      external: ["playwright", "axe-core", "pi-blackhole", "esbuild"],
      banner: {
        js: `import { createRequire as __createRequire } from "node:module";
const ${ROOT} = new URL("./", import.meta.url);
const require = __createRequire(import.meta.url);`,
      },
      plugins: [hostModules, sourceUrls(dir)],
      logLevel: "silent",
    });
    await rename(staged, join(dir, RUNTIME_BUNDLE));
  } finally {
    await rm(staged, { force: true });
  }
}

/** The update step: a version that cannot be bundled still installs, and loads from its sources. */
export async function bundleStagedRuntime(dir: string, entry: string): Promise<ValidationStep> {
  const name = "runtime bundle";
  if (entry !== DEFAULT_BUNDLE_ENTRY) return { name, status: "skipped", detail: `custom entry ${entry}` };
  try {
    // Always built from these sources: one that came with the tree could be from others.
    await rm(join(dir, RUNTIME_BUNDLE), { force: true });
    await buildRuntimeBundle(dir);
    return { name, status: "passed" };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { name, status: "skipped", detail: `loads from sources: ${reason.split("\n")[0]}` };
  }
}
