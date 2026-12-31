import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import {
  RemoteDockerConfigError,
  loadClustersConfig,
  loadRepoConfig,
  parseClustersConfig,
  parseRepoConfig,
  resolveCluster,
} from "../../src/remoteDocker/config.ts";

test("built-in clusters: whiteale enabled with the verified facts, futurama disabled", () => {
  const cfg = parseClustersConfig(undefined);
  assert.equal(cfg.defaultCluster, "whiteale");
  const w = cfg.clusters.whiteale!;
  assert.deepEqual(
    [w.enabled, w.ssh, w.partition, w.reservation, w.nodelist, w.feature],
    [true, "woodpecker-ci", "compute", "whiteale-ci-share", "kvm-node-3", "docker"],
  );
  assert.deepEqual(w.defaults, { cpus: 4, mem: "8G", time: "1h" });
  assert.equal(cfg.clusters.futurama!.enabled, false);
});

test("clusters file overrides key by key and can enable futurama", () => {
  const cfg = parseClustersConfig(
    parseYaml(`
clusters:
  whiteale:
    nodelist: kvm-node-4
    wpciDockerRun: /opt/wpci-docker-run
    defaults: { mem: 16G }
  futurama:
    enabled: true
    partition: batch
`),
  );
  assert.equal(cfg.clusters.whiteale!.nodelist, "kvm-node-4");
  assert.equal(cfg.clusters.whiteale!.wpciDockerRun, "/opt/wpci-docker-run");
  assert.deepEqual(cfg.clusters.whiteale!.defaults, { cpus: 4, mem: "16G", time: "1h" });
  assert.equal(cfg.clusters.whiteale!.reservation, "whiteale-ci-share");
  assert.equal(resolveCluster(cfg, "futurama").partition, "batch");
});

test("resolveCluster refuses a disabled or unknown cluster with a clear message", () => {
  const cfg = parseClustersConfig(undefined);
  assert.throws(() => resolveCluster(cfg, "futurama"), /disabled.*enabled clusters: whiteale/);
  assert.throws(() => resolveCluster(cfg, "nope"), /unknown cluster `nope`/);
  assert.equal(resolveCluster(cfg).name, "whiteale");
});

test("clusters file validation names the key", () => {
  assert.throws(() => parseClustersConfig({ clusterz: {} }), /unknown key\(s\) clusterz/);
  assert.throws(() => parseClustersConfig({ clusters: { a: { enabled: "yes" } } }), /`enabled` must be true or false/);
  assert.throws(
    () => parseClustersConfig({ clusters: { whiteale: { defaults: { cpus: 0 } } } }),
    /`cpus` must be an integer/,
  );
  assert.throws(
    () => parseClustersConfig({ clusters: { whiteale: { defaults: { mem: "lots" } } } }),
    /`mem` must look like/,
  );
  assert.throws(() => parseClustersConfig({ clusters: { x: { enabled: true, ssh: "x" } } }), /needs `wpciDockerRun`/);
  assert.throws(() => parseClustersConfig({ defaultCluster: "ghost" }), /defaultCluster `ghost` is not defined/);
  assert.throws(
    () => parseClustersConfig({ clusters: { whiteale: { workdir: "relative/dir" } } }),
    /absolute or start with ~\//,
  );
});

test("repo config defaults: Dockerfile at root, no test means build only", () => {
  const cfg = parseRepoConfig(undefined);
  assert.deepEqual(cfg, { dockerfile: "Dockerfile", context: ".", buildArgs: {} });
  assert.equal(cfg.test, undefined);
});

test("repo config parses every key", () => {
  const cfg = parseRepoConfig({
    dockerfile: "./docker/Dockerfile.ci",
    context: "app",
    test: "make test",
    cpus: 8,
    mem: "16G",
    time: "2h",
    buildArgs: { PY: 3.12, FLAG: true, NAME: "x" },
  });
  assert.deepEqual(cfg, {
    dockerfile: "docker/Dockerfile.ci",
    context: "app",
    test: "make test",
    cpus: 8,
    mem: "16G",
    time: "2h",
    buildArgs: { PY: "3.12", FLAG: "true", NAME: "x" },
  });
});

test("repo config rejects bad input with the file and key", () => {
  assert.throws(() => parseRepoConfig({ dockerfil: "x" }), /\.pi\/remote-docker\.yaml: unknown key\(s\) dockerfil/);
  assert.throws(() => parseRepoConfig({ dockerfile: "/etc/Dockerfile" }), /`dockerfile` must be a path relative/);
  assert.throws(() => parseRepoConfig({ context: "../x" }), /`context` must be a path relative/);
  assert.throws(() => parseRepoConfig({ cpus: "many" }), /`cpus` must be an integer/);
  assert.throws(() => parseRepoConfig({ time: "soon" }), /`time` must look like/);
  assert.throws(() => parseRepoConfig({ buildArgs: { "bad name": "x" } }), /invalid build arg name/);
  assert.throws(() => parseRepoConfig({ buildArgs: { A: { b: 1 } } }), /build arg `A`/);
  assert.throws(() => parseRepoConfig(["x"]), RemoteDockerConfigError);
});

test("loaders read the YAML files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-rd-config-"));
  assert.equal((await loadClustersConfig(dir, {})).defaultCluster, "whiteale");
  await writeFile(join(dir, "remote-docker.yaml"), "clusters:\n  whiteale:\n    nodelist: kvm-node-5\n");
  assert.equal((await loadClustersConfig(dir, {})).clusters.whiteale!.nodelist, "kvm-node-5");
  await mkdir(join(dir, ".pi"));
  assert.deepEqual(await loadRepoConfig(dir), { dockerfile: "Dockerfile", context: ".", buildArgs: {} });
  await writeFile(join(dir, ".pi", "remote-docker.yaml"), "test: echo hi\ncpus: 2\n");
  assert.deepEqual(await loadRepoConfig(dir), {
    dockerfile: "Dockerfile",
    context: ".",
    buildArgs: {},
    test: "echo hi",
    cpus: 2,
  });
});

test("a broken file is reported without its content, which may hold a secret build arg", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-rd-config-"));
  await mkdir(join(dir, ".pi"));
  const loaders = [
    { path: join(dir, "remote-docker.yaml"), load: () => loadClustersConfig(dir, {}) },
    { path: join(dir, ".pi", "remote-docker.yaml"), load: () => loadRepoConfig(dir) },
  ];
  for (const { path, load } of loaders) {
    for (const [line, reason] of [
      ["TOKEN: a: hunter2", "BLOCK_AS_IMPLICIT_KEY at line 1, column 8"],
      ["TOKEN: *hunter2", "invalid YAML"], // this error names the value itself and has no code
    ]) {
      await writeFile(path, `${line}\n`);
      await assert.rejects(load(), new RemoteDockerConfigError(`${path}: unreadable: ${reason}`));
    }
  }
});
