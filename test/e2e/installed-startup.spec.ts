import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "playwright/test";

test("installed Pi starts a fresh generation without recompiling the whole graph", async () => {
  test.setTimeout(90000);
  const cwd = test.info().outputPath("home");
  const root = join(cwd, "install");
  const version = join(root, "versions", "v1");
  mkdirSync(version, { recursive: true });
  for (const path of ["package.json", "src", "extensions", "scripts"])
    cpSync(path, join(version, path), { recursive: true });
  symlinkSync(realpathSync("node_modules"), join(version, "node_modules"));
  writeFileSync(
    join(version, ".pi-engineering-install.json"),
    JSON.stringify({
      id: "v1",
      version: "0.2.0-probe",
      commit: null,
      channel: "main",
      source: "local",
      installedAt: new Date().toISOString(),
      runtimeApi: 1,
    }),
  );
  symlinkSync("versions/v1", join(root, "current"));
  const result = spawnSync(
    resolve("node_modules/.bin/pi"),
    ["--no-extensions", "-e", resolve("src/runtime/host/entry.ts"), "--no-session", "--mode", "rpc"],
    {
      cwd,
      timeout: 75000,
      killSignal: "SIGKILL",
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        PI_CODING_AGENT_DIR: join(cwd, "agent"),
        PI_ENGINEERING_HOME: root,
        PI_SELF_UPDATE: "off",
        PI_ENGINEERING_PRIORART_REBUILD: "0",
        PI_ENGINEERING_UPDATE_CHECK: "0",
        PI_ENGINEERING_AUTO_RELOAD: "0",
      },
      input: '{"type":"prompt","message":"/pie status"}\n',
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("0.2.0-probe");
  const elapsed = Number(/runtime ready in (\d+)ms/.exec(result.stderr)?.[1]);
  console.log("Host ready in", elapsed, "ms");
  expect(elapsed).toBeLessThan(8000);
});
