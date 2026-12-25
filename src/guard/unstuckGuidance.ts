/**
 * "Unstuck" guidance for bash results: short notes that steer the model away
 * from failure loops seen in real sessions. A note is appended to a finished
 * call's result; no call is ever blocked or rewritten. (Docker without a local
 * daemon is src/remoteDocker/guidance.ts; repeated calls are toolCallGuard.ts.)
 *
 * Commands are read with the shell parser of src/taskDiscipline, so quoted text,
 * heredoc bodies and search patterns never count as a command. A command that
 * does not parse with certainty gets no note: silence beats a wrong hint.
 *
 * PI_UNSTUCK_GUIDANCE=0 turns all of it off.
 */

import { type SimpleCommand, parseShell } from "../taskDiscipline/shell.ts";

export const LONG_REMOTE_GUIDANCE =
  "This build or test ran in the foreground over ssh and hit the tool timeout. Run it detached (`ssh host 'nohup cmd > log 2>&1 &'`), then read the log.";
export const CHECKS_PENDING_GUIDANCE =
  "Exit code 8 means checks are still pending, not failed. Wait once with `gh pr checks <n> --watch`.";
export const SECRET_GUIDANCE =
  "This command printed a credentials file. Do not repeat or quote its values; pass secrets to commands without printing them.";

const WRAPPERS = new Set(["sudo", "env", "command", "exec", "nice", "time"]);

interface Command {
  name: string;
  args: string[];
  source: SimpleCommand;
}

/** The simple commands of a line, wrappers and `VAR=x` prefixes removed; none when it does not parse cleanly. */
function commandsOf(line: string): Command[] {
  const parsed = parseShell(line);
  if (parsed.issues.length > 0) return [];
  return parsed.commands.flatMap((source) => {
    let i = 0;
    while (i < source.argv.length && (WRAPPERS.has(source.argv[i]!) || /^[A-Za-z_]\w*=/.test(source.argv[i]!))) i++;
    const word = source.argv[i];
    return word ? [{ name: word.slice(word.lastIndexOf("/") + 1), args: source.argv.slice(i + 1), source }] : [];
  });
}

/** ssh options that take their value as the next word (ssh(1)). */
const SSH_VALUE_OPTION = /^-[A-Za-z]*[BbcDEeFIiJLlmOopQRSWw]$/;

/** The command line an `ssh` call runs on the remote host. */
function remoteCommand(args: string[]): string {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i += SSH_VALUE_OPTION.test(args[i]!) ? 2 : 1;
  return args.slice(i + 1).join(" ");
}

function isLongJob({ name, args }: Command): boolean {
  if (/^(?:mvn|mvnw|gradle|gradlew|sbt|pytest|make)$/.test(name)) return true;
  if (name === "cargo" || name === "go") return /^(?:build|test)$/.test(args[0] ?? "");
  if (/^(?:npm|pnpm|yarn)$/.test(name)) return /^(?:test|build)$/.test((args[0] === "run" ? args[1] : args[0]) ?? "");
  return /^python3?$/.test(name) && args[0] === "-m" && args[1] === "pytest";
}

/** `ssh host '<build or test>'`, run in the foreground. */
export function isForegroundLongRemoteJob(line: string): boolean {
  return commandsOf(line).some(({ name, args }) => name === "ssh" && commandsOf(remoteCommand(args)).some(isLongJob));
}

const SECRET_FILE =
  /(?:^|\/)\.config\/herdr-engineering\/secrets\/[^/]+$|(?:^|\/)\.aws\/credentials$|(?:^|\/)\.config\/gh\/hosts\.yml$|(?:^|\/)[\w.-]*\.env(?:\.[\w-]+)?$/;
/** Checked-in templates hold placeholders, not secrets. */
const TEMPLATE_FILE = /\.(?:example|sample|template|dist|defaults?)$|(?:^|\/)(?:example|sample|template)\.env$/i;
const SEARCH = new Set(["grep", "egrep", "fgrep", "rg"]);
const WHOLE_FILE = new Set(["cat", "bat", "less", "more", "head", "tail", "tac", "nl", "strings"]);
/** Search output that shows a count, a file name, only the match, or nothing. */
const VALUELESS_SEARCH =
  /^(?:-[A-Za-z]*[clLqo][A-Za-z]*|--(?:count|files-with(?:out)?-match(?:es)?|quiet|only-matching))$/;

/** A lone command that prints a credentials file: piped, redirected or substituted output is not judged. */
export function printsSecretFile(line: string): boolean {
  if (/[|`]|\$\(|<\(/.test(line)) return false;
  return commandsOf(line).some(({ name, args, source }) => {
    if (source.redirects.some((r) => r.op.includes(">") && r.target !== "/dev/null" && !/^\d$/.test(r.target)))
      return false;
    let files = args.filter((arg) => !arg.startsWith("-"));
    if (SEARCH.has(name)) {
      if (args.some((arg) => VALUELESS_SEARCH.test(arg))) return false;
      files = files.slice(1); // the first operand is the pattern
    } else if (!WHOLE_FILE.has(name)) return false;
    return files.some((file) => SECRET_FILE.test(file) && !TEMPLATE_FILE.test(file));
  });
}

const EXIT_CODE = /Command exited with code (\d+)\s*$/;
const TIMED_OUT = /Command timed out after \d+ seconds/;
const BAD_FLAG = /\b(?:invalid choice|unrecognized arguments?|unknown (?:option|flag)|no such option)\b/i;

/** Guidance to append to a finished bash call's result, or undefined. `isError` is Pi's own verdict on the call. */
export function guidanceForBashResult(line: string, output: string, isError: boolean): string | undefined {
  const notes: string[] = [];
  if (isError) {
    const commands = commandsOf(line);
    const exit = Number(EXIT_CODE.exec(output)?.[1] ?? 0);
    const last = commands.at(-1);
    if (exit === 8 && last?.name === "gh" && last.args[0] === "pr" && last.args[1] === "checks") {
      const pr = last.args.slice(2).find((arg) => /^\d+$/.test(arg));
      notes.push(pr ? CHECKS_PENDING_GUIDANCE.replace("<n>", pr) : CHECKS_PENDING_GUIDANCE);
    }
    // One command only: in a chain the rejected flag cannot be pinned on a command.
    if (exit > 0 && commands.length === 1 && last && BAD_FLAG.test(output))
      notes.push(`\`${last.name}\` rejected an argument. Read its \`--help\` before retrying; do not guess flags.`);
    if (TIMED_OUT.test(output) && isForegroundLongRemoteJob(line)) notes.push(LONG_REMOTE_GUIDANCE);
  }
  if (!isError && printsSecretFile(line)) notes.push(SECRET_GUIDANCE);
  return notes.length > 0 ? notes.join("\n") : undefined;
}

interface UnstuckHost {
  on(
    event: "tool_result",
    handler: (event: { toolName: string; input: unknown; isError?: boolean; content?: unknown[] }) => unknown,
  ): unknown;
}

export function registerUnstuckGuidance(pi: UnstuckHost, env: NodeJS.ProcessEnv = process.env): void {
  if (/^(0|false|off|no)$/i.test(env.PI_UNSTUCK_GUIDANCE ?? "")) return;
  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash") return undefined;
    const command = (event.input as { command?: unknown } | undefined)?.command;
    if (typeof command !== "string") return undefined;
    const content = (event.content ?? []) as { type?: string; text?: string }[];
    const output = content.map((part) => (part?.type === "text" ? (part.text ?? "") : "")).join("\n");
    const note = guidanceForBashResult(command, output, event.isError === true);
    return note ? { content: [...content, { type: "text", text: `\n\n[pi-engineering] ${note}` }] } : undefined;
  });
}
