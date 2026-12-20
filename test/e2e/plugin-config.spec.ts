import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "playwright/test";

test("Pi registers priorart in the selected profile and preserves unrelated MCP entries", async () => {
  test.setTimeout(90000);
  const home = test.info().outputPath("home");
  const profile = join(home, "profile");
  mkdirSync(profile, { recursive: true });
  const path = join(profile, "mcp.json");
  const other = { command: "node", args: ["--version"] };
  writeFileSync(path, JSON.stringify({ mcpServers: { other } }));
  const output = execFileSync(
    resolve("node_modules/.bin/pi"),
    ["--no-extensions", "-e", resolve("extensions/index.ts"), "--no-session", "--mode", "rpc"],
    {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        PI_CODING_AGENT_DIR: profile,
        PI_ENGINEERING_PRIORART_REBUILD: "0",
        PI_SELF_UPDATE: "off",
      },
      timeout: 75000,
      killSignal: "SIGKILL",
      input: '{"type":"get_commands"}\n',
      encoding: "utf8",
    },
  );
  expect(output).toContain('"name":"engineering-tools"');
  expect(JSON.parse(readFileSync(path, "utf8")).mcpServers).toEqual({
    other,
    priorart: { command: join(home, ".local/bin/priorart"), args: [join(home, ".config/priorart/priorart.json")] },
  });
  expect(existsSync(join(home, ".pi/agent/mcp.json"))).toBe(false);
});
