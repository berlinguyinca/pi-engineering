/**
 * Which commands of a shell line does the line's exit code speak for? Exit 0 says that every command
 * of the last `&&` chain passed, and nothing about commands before a `;`, in a pipe, in the
 * background, in a substitution, negated, or followed by `|| true`.
 */
import { stripShellData } from "../guard/shellTargets.ts";
import { parseShell } from "../taskDiscipline/shell.ts";

const blank = (text: string) => text.replace(/[^\n]/g, " ").replace(/\n/g, " ");

/** Index of the first command, of `total` in `line`, that the exit code speaks for; `total` for none. */
export function shownFrom(line: string, total: number): number {
  const code = stripShellData(line)
    .replace(/\\\n/g, "  ")
    .replace(/[;\s]+$/, "");
  // The same length with everything blanked that only looks like an operator.
  const operators = code
    .replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (q) => "Q".repeat(q.length))
    .replace(/&>>?|\d?>&\d?-?/g, blank)
    .replace(/(&&|\|)\s*\n\s*/g, (m, op: string) => op + blank(m.slice(op.length)));
  let start = 0;
  if (!/(^|[;\n&])\s*set\s+-[a-z]*e/.test(operators))
    for (const m of operators.matchAll(/;|\n|(?<!&)&(?!&)/g)) start = m.index + 1;
  const chain = operators.slice(start);
  // `|| exit 1` and `|| false` keep a failure a failure.
  const rest = chain.replace(/\|\|\s*(exit\s+([1-9]\d*|\$\?)|false|return\s+1)\b/g, " ");
  if (rest.includes("||") || (rest.includes("|") && !/\bpipefail\b/.test(operators))) return total;
  if (/(^|[;&|\n(])\s*!\s/.test(rest) || /^\s*(if|while|until)\b/.test(rest)) return total;
  if (start === 0) return 0;
  const last = parseShell(code.slice(start));
  return last.issues.length > 0 ? total : Math.max(0, total - last.commands.length);
}

/** Does `name` run inside `$(...)` or backticks? Its exit code is then usually lost. */
export function inSubstitution(line: string, name: string): boolean {
  return [...line.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)].some((m) => (m[1] ?? m[2] ?? "").includes(name));
}
