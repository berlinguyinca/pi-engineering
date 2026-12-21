import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const webRevision = "2970b991b846077bf0b5bfc801ed265998f0f0c5";
const source = "https://github.com/berlinguyinca/pi-web-agent.git";
const gateway = "https://llm.metabolomics.us/v1";

export function launchOptions(home: string, checkout: string, length: "short" | "medium") {
  const env = {
    HOME: home,
    LANG: "en_US.UTF-8",
    PATH: (process.env.PATH ?? "/usr/bin:/bin")
      .split(":")
      .filter((path) => path.startsWith("/"))
      .join(":"),
    TERM: process.env.TERM ?? "xterm-256color",
    PI_WEB_SUPERVISED: "1",
    PI_WEB_LENGTH: length,
  };
  const args = [
    "--no-extensions",
    "--no-mcp",
    "--no-builtin-tools",
    "--no-skills",
    "--no-themes",
    "--no-session",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-approve",
    "--provider",
    "metabolomics",
    "--model",
    "qwen4",
    "-e",
    join(checkout, "dist/supervised.js"),
  ];
  return { env, args };
}

function gatewayKey() {
  const config = JSON.parse(readFileSync(join(homedir(), ".pi/agent/models.json"), "utf8"));
  const provider = config?.providers?.metabolomics;
  if (
    provider?.baseUrl !== gateway ||
    typeof provider.apiKey !== "string" ||
    !provider.apiKey ||
    provider.apiKey.startsWith("!")
  )
    throw Error("A configured Pi gateway is required");
  return provider.apiKey as string;
}

function prepare(checkout: string, env: NodeJS.ProcessEnv) {
  mkdirSync(checkout);
  const options = { cwd: checkout, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } };
  execFileSync("git", ["init", "-q"], options);
  execFileSync("git", ["fetch", "--depth=1", source, webRevision], options);
  execFileSync("git", ["checkout", "-q", "--detach", webRevision], options);
  execFileSync("npm", ["ci", "--ignore-scripts", "--no-fund", "--no-audit"], options);
  execFileSync("npm", ["run", "build"], options);
}

export function installProvider(home: string, key: string) {
  mkdirSync(join(home, ".pi"), { mode: 0o700 });
  const agent = join(home, ".pi/agent");
  mkdirSync(agent, { mode: 0o700 });
  const provider = {
    baseUrl: gateway,
    api: "openai-completions",
    apiKey: key,
    models: [{ id: "qwen4", name: "qwen4", contextWindow: 32000, maxTokens: 4096 }],
  };
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { metabolomics: provider } }), {
    mode: 0o600,
    flag: "wx",
  });
}

function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI)
    throw Error("Supervised research requires an interactive terminal outside CI");
  const length = process.argv[2] ?? "short";
  if ((length !== "short" && length !== "medium") || process.argv.length > 3)
    throw Error("Usage: node scripts/supervised-web.ts [short|medium]");
  const key = gatewayKey();
  const home = mkdtempSync(join(tmpdir(), "pi-supervised-"));
  try {
    const checkout = join(home, "research");
    const { env, args } = launchOptions(home, checkout, length);
    console.log("Preparing supervised public research from", source, webRevision);
    prepare(checkout, env);
    installProvider(home, key);
    const result = spawnSync("pi", args, { cwd: home, env, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
