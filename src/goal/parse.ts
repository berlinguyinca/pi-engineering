/** `/goal` argument parsing. Pure. */

export const MAX_CONDITION_CHARS = 4000;

export const GOAL_USAGE =
  '/goal [--check "<command>"]... [--max-turns N] [--max-tokens N] -- <condition> | /goal | /goal pause | /goal resume | /goal clear';

export type GoalCommand =
  | { kind: "status" }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "clear" }
  | { kind: "set"; condition: string; checks: string[]; maxTurns?: number; maxTokens?: number }
  | { kind: "invalid"; error: string };

const invalid = (error: string): GoalCommand => ({ kind: "invalid", error });

interface Word {
  text: string;
  end: number;
  closed: boolean;
}

/**
 * One option word. Single quotes are literal. Inside double quotes only `\"`
 * is an escape, so a check reaches the shell as typed (`"grep '\d' x"`).
 */
function readWord(input: string, start: number): Word {
  let i = start;
  let text = "";
  while (i < input.length && !/\s/.test(input[i] as string)) {
    const quote = input[i] as string;
    if (quote !== '"' && quote !== "'") {
      text += quote;
      i++;
      continue;
    }
    i++;
    while (i < input.length && input[i] !== quote) {
      if (quote === '"' && input[i] === "\\" && input[i + 1] === '"') i++;
      text += input[i];
      i++;
    }
    if (i >= input.length) return { text, end: i, closed: false };
    i++;
  }
  return { text, end: i, closed: true };
}

export function parseGoalCommand(args: string): GoalCommand {
  const input = args.trim();
  if (input === "") return { kind: "status" };
  if (input === "pause" || input === "resume" || input === "clear") return { kind: input };

  const checks: string[] = [];
  let maxTurns: number | undefined;
  let maxTokens: number | undefined;
  let condition = input;
  if (input.startsWith("--")) {
    let rest: string | undefined;
    let i = 0;
    while (i < input.length) {
      const option = readWord(input, i);
      i = option.end;
      if (option.text === "--") {
        rest = input.slice(i);
        break;
      }
      const eq = option.text.startsWith("--") ? option.text.indexOf("=") : -1;
      const name = eq > 0 ? option.text.slice(0, eq) : option.text;
      if (name !== "--check" && name !== "--max-turns" && name !== "--max-tokens") {
        return invalid(
          name.startsWith("--") ? `unknown option ${name}` : `"--" must separate the options from the goal`,
        );
      }
      let value = option.text.slice(eq + 1);
      let closed = option.closed;
      if (eq <= 0) {
        while (i < input.length && /\s/.test(input[i] as string)) i++;
        const word = readWord(input, i);
        i = word.end;
        value = word.text;
        closed = word.closed;
      }
      if (!closed) return invalid(`${name} has an unclosed quote`);
      if (value.trim() === "" || value === "--") return invalid(`${name} needs a value`);
      if (name === "--check") {
        checks.push(value);
      } else {
        const n = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1)
          return invalid(`${name} must be a positive integer`);
        if (name === "--max-turns") maxTurns = n;
        else maxTokens = n;
      }
      while (i < input.length && /\s/.test(input[i] as string)) i++;
    }
    if (rest === undefined) return invalid(`"--" must separate the options from the goal`);
    condition = rest;
  }
  condition = condition.trim();
  if (condition === "") return invalid("the goal is empty");
  if (condition.length > MAX_CONDITION_CHARS)
    return invalid(`the goal is longer than ${MAX_CONDITION_CHARS} characters`);
  return {
    kind: "set",
    condition,
    checks,
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}
