/**
 * The one-file build of an installed runtime (src/update/runtimeBundle.ts) and
 * its use by the loader: same runtime as the sources, and never the reason a
 * session does not start.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { DEFAULT_BUNDLE_ENTRY, RUNTIME_BUNDLE } from "../../src/runtime/host/bundleFile.ts";
import { publishHostModules } from "../../src/runtime/host/hostModules.ts";
import { importRuntimeModule, snapshotRuntimeSource } from "../../src/runtime/host/loader.ts";
import { InstallLayout } from "../../src/update/installLayout.ts";
import { parseCandidateMetadata } from "../../src/update/metadata.ts";
import { probeCandidate } from "../../src/update/probe.ts";
import { buildRuntimeBundle, bundleStagedRuntime } from "../../src/update/runtimeBundle.ts";
import { validateCandidate } from "../../src/update/validate.ts";

const repo = resolve(import.meta.dirname, "../..");
const root = mkdtempSync(join(tmpdir(), "rt-bundle-"));
let installed = "";

before(async () => {
  installed = await snapshotRuntimeSource(repo, join(root, "versions"), "v");
  await buildRuntimeBundle(installed);
});
after(() => rmSync(root, { recursive: true, force: true }));

function fixture(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** What the loader wrote to stderr while `run` ran. */
async function stderrOf(run: () => Promise<unknown>): Promise<string> {
  const write = process.stderr.write;
  let text = "";
  process.stderr.write = ((chunk: unknown) => {
    text += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    await run();
  } finally {
    process.stderr.write = write;
  }
  return text;
}

test("a bundled runtime registers and reloads exactly like its sources", async () => {
  const bundled = await probeCandidate(installed, DEFAULT_BUNDLE_ENTRY, join(root, "gens-bundled"));
  process.env.PI_ENGINEERING_BUNDLE = "0";
  let sources: typeof bundled;
  try {
    sources = await probeCandidate(installed, DEFAULT_BUNDLE_ENTRY, join(root, "gens-sources"));
  } finally {
    delete process.env.PI_ENGINEERING_BUNDLE;
  }
  assert.equal(bundled.ok, true, bundled.failure);
  assert.deepEqual(bundled, sources);
});

test("a snapshot loads the bundle, and its sources when the bundle is turned off or broken", async () => {
  const snapshot = await snapshotRuntimeSource(installed, join(root, "gens-pick"), "g1");
  assert.ok(existsSync(join(snapshot, RUNTIME_BUNDLE)), "the bundle travels with the snapshot");
  const load = () => importRuntimeModule(snapshot, DEFAULT_BUNDLE_ENTRY, 1, undefined, true);
  const bundle = await import(pathToFileURL(join(snapshot, RUNTIME_BUNDLE)).href);
  assert.equal((await load()).createRuntime, bundle.createRuntime);
  process.env.PI_ENGINEERING_BUNDLE = "0";
  try {
    assert.notEqual((await load()).createRuntime, bundle.createRuntime);
  } finally {
    delete process.env.PI_ENGINEERING_BUNDLE;
  }

  const broken = await snapshotRuntimeSource(installed, join(root, "gens-broken"), "g1");
  writeFileSync(join(broken, RUNTIME_BUNDLE), 'throw new Error("damaged bundle");\n');
  let module: Awaited<ReturnType<typeof load>> | undefined;
  const said = await stderrOf(async () => {
    module = await importRuntimeModule(broken, DEFAULT_BUNDLE_ENTRY, 1, undefined, true);
  });
  assert.equal(typeof module?.createRuntime, "function");
  assert.match(said, /runtime bundle not used, loading sources: damaged bundle/);
});

test("validation runs the bundle, and drops one that fails instead of refusing the update", async () => {
  const validate = async (name: string, bundle?: string) => {
    const dir = await snapshotRuntimeSource(installed, join(root, "staging"), name);
    if (bundle !== undefined) writeFileSync(join(dir, RUNTIME_BUNDLE), bundle);
    const metadata = parseCandidateMetadata(readFileSync(join(dir, "package.json"), "utf8"), DEFAULT_BUNDLE_ENTRY);
    const result = await validateCandidate({
      dir,
      metadata,
      runningPiVersion: "1.8.0",
      supportedRuntimeApis: [metadata.runtimeApi],
      stateDir: null,
      mode: "quick",
    });
    return { result, kept: existsSync(join(dir, RUNTIME_BUNDLE)) };
  };

  const good = await validate("good");
  assert.equal(good.result.ok, true, JSON.stringify(good.result.steps));
  assert.equal(good.kept, true);

  for (const [name, bundle] of [
    [
      "does-not-start",
      'export const runtimeApi = 1;\nexport async function createRuntime() { throw new Error("bad build"); }\n',
    ],
    ["does-not-import", 'throw new Error("bad build");\n'],
  ] as const) {
    const bad = await validate(name, bundle);
    assert.equal(bad.result.ok, true, `${name}: ${JSON.stringify(bad.result.steps)}`);
    assert.equal(bad.kept, false, name);
    assert.match(bad.result.steps.find((s) => s.name === "runtime bundle")?.detail ?? "", /dropped/, name);
  }
});

test("a version already installed takes over the validated state of the bundle", async () => {
  const layout = new InstallLayout(join(root, "install"));
  const stage = (name: string, bundle?: string) =>
    fixture(`install/staging/${name}`, { "a.ts": "a", ...(bundle ? { [RUNTIME_BUNDLE]: bundle } : {}) });
  const target = await layout.install(stage("s1"), "0.0.1-aaaaaaaaaaaa");
  await layout.install(stage("s2", "built"), "0.0.1-aaaaaaaaaaaa");
  assert.equal(readFileSync(join(target, RUNTIME_BUNDLE), "utf8"), "built");
  await layout.install(stage("s3"), "0.0.1-aaaaaaaaaaaa");
  assert.equal(existsSync(join(target, RUNTIME_BUNDLE)), false, "a dropped build is dropped there too");
  assert.equal(readFileSync(join(target, "a.ts"), "utf8"), "a");
});

test("esbuild is optional: a dependency tree without it must not refuse an update", () => {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  assert.equal(pkg.dependencies.esbuild, undefined);
  assert.equal(typeof pkg.optionalDependencies.esbuild, "string");
});

test("each bundled source keeps its own import.meta.url and shares the host's packages", async () => {
  const dir = fixture("urls", {
    [DEFAULT_BUNDLE_ENTRY]:
      'export { url, text } from "../../lib/a.ts";\nexport const own = import.meta.url;\nexport { Type } from "typebox";\n',
    "src/lib/a.ts":
      '#!/usr/bin/env node\nexport const url: string = import.meta.url;\nexport const text = "import.meta.url";\n',
  });
  await buildRuntimeBundle(dir);
  await publishHostModules();
  const mod = await import(pathToFileURL(join(dir, RUNTIME_BUNDLE)).href);
  assert.equal(mod.url, pathToFileURL(join(dir, "src/lib/a.ts")).href);
  assert.equal(mod.own, pathToFileURL(join(dir, DEFAULT_BUNDLE_ENTRY)).href);
  assert.equal(mod.text, "import.meta.url", "a string that says so is left alone");
  assert.equal(mod.Type, (await import("typebox")).Type);
});

test("a version that cannot be bundled is reported, leaves nothing behind and still installs", async () => {
  const dir = fixture("invalid", { [DEFAULT_BUNDLE_ENTRY]: "export const = ;\n", [RUNTIME_BUNDLE]: "stale" });
  const step = await bundleStagedRuntime(dir, DEFAULT_BUNDLE_ENTRY);
  assert.equal(step.status, "skipped");
  assert.match(step.detail ?? "", /loads from sources/);
  assert.deepEqual(readdirSync(dir), ["src"]);
  assert.equal((await bundleStagedRuntime(dir, "other.ts")).status, "skipped");
});

test("a snapshot copies what the package needs and nothing it excludes", async () => {
  const dir = fixture("copy", {
    "a.ts": "a",
    ".hidden/b": "b",
    "src/deep/test/c.ts": "c",
    "src/x.zip": "zip",
    "test/no.ts": "no",
    "docs/no.md": "no",
    "node_modules/p/index.js": "p",
    "services/s/node_modules/q/index.js": "q",
  });
  const snap = await snapshotRuntimeSource(dir, join(root, "gens-copy"), "g1");
  assert.deepEqual(readdirSync(snap).sort(), [".hidden", "a.ts", "node_modules", "services", "src"]);
  assert.equal(readFileSync(join(snap, "src/deep/test/c.ts"), "utf8"), "c", "only the top-level test/ is excluded");
  assert.equal(existsSync(join(snap, "src/x.zip")), false);
  assert.equal(readFileSync(join(snap, "services/s/node_modules/q/index.js"), "utf8"), "q");
});
