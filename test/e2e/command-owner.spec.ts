import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "playwright/test";

for (const first of ["package", "host"]) {
  test(`installed Pi keeps one updater with ${first} first`, async () => {
    test.setTimeout(90000);
    const cwd = test.info().outputPath("home");
    const root = join(cwd, "install");
    const pkg = join(cwd, "package");
    const version = join(root, "versions", "v1");
    for (const dir of [pkg, version]) {
      mkdirSync(dir, { recursive: true });
      for (const path of ["package.json", "src", "extensions", "scripts"])
        cpSync(path, join(dir, path), { recursive: true });
      symlinkSync(realpathSync("node_modules"), join(dir, "node_modules"));
    }
    writeFileSync(
      join(version, ".pi-engineering-install.json"),
      JSON.stringify({
        id: "v1",
        version: "0.2.0",
        commit: null,
        channel: "main",
        source: "local",
        installedAt: new Date().toISOString(),
        runtimeApi: 1,
      }),
    );
    symlinkSync("versions/v1", join(root, "current"));
    const entries = [join(pkg, "extensions/index.ts"), join(pkg, "src/runtime/host/entry.ts")];
    if (first === "host") entries.reverse();
    const output = execFileSync(
      resolve("node_modules/.bin/pi"),
      ["--no-extensions", ...entries.flatMap((path) => ["-e", path]), "--no-session", "--mode", "rpc"],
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
        input: '{"type":"get_commands"}\n{"type":"prompt","message":"/pie status"}\n',
      },
    );
    expect(output).toContain("Duplicate package entry suppressed");
    expect(output).toContain('"name":"update"');
    expect(output).not.toContain('"name":"update:1"');
  });
}
