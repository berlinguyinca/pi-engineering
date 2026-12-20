import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { parse } from "yaml";
import { safeGitSyncOut } from "../git/safeGit.ts";

const dimensions = ["goals", "acceptance", "boundaries", "alternatives", "assumptions"] as const;
type Dimension = (typeof dimensions)[number];
type Decision = { question: string; answer: string; source: string };
export interface GatePolicy {
  minutes?: number;
  lines?: number;
  aggregate?: number;
  dimension?: number;
  positions?: Partial<Record<Dimension, string>>;
  maxBytes?: number;
  directories?: Record<string, number>;
  forbidden?: string[];
  lint?: boolean;
  requireIntake?: boolean;
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
function policy(v: unknown): GatePolicy {
  if (!record(v)) throw Error("expected architecture mapping");
  for (const [key, value] of Object.entries(v)) {
    const valid = () => {
      switch (key) {
        case "minutes":
        case "lines":
        case "maxBytes":
          return positive(value);
        case "aggregate":
        case "dimension":
          return typeof value === "number" && value >= 0 && value <= 1;
        case "lint":
        case "requireIntake":
          return typeof value === "boolean";
        case "directories":
          return (
            record(value) &&
            Object.entries(value).every(
              ([k, n]) => text(k) && !k.split("/").some((part) => ["", "..", "."].includes(part)) && positive(n),
            )
          );
        case "forbidden":
          return Array.isArray(value) && value.every(text);
        case "positions":
          return record(value) && Object.entries(value).every(([k, v]) => dimensions.some((d) => d === k) && text(v));
        default:
          return false;
      }
    };
    if (!valid()) throw Error(`invalid architecture setting ${key}`);
  }
  return v;
}

export function evaluateIntake(input: unknown, settings: GatePolicy) {
  const config = policy(settings);
  if (!record(input) || !positive(input.minutes)) throw Error("a positive estimate in minutes is required");
  const failures: string[] = [];
  const limit = config.minutes ?? 120;
  const parts = input.parts;
  if (input.minutes > limit || parts !== undefined) {
    if (
      !Array.isArray(parts) ||
      parts.length < 2 ||
      !parts.every((p) => record(p) && text(p.task) && positive(p.minutes) && p.minutes <= limit) ||
      parts.reduce((sum, p) => sum + p.minutes, 0) < input.minutes
    )
      failures.push(`break down the estimate into tasks of at most ${limit} minutes covering the total`);
  }
  const decisions = {} as Record<Dimension, Decision[]>;
  const scores = {} as Record<Dimension, number>;
  const unresolved: string[] = [];
  let blocking: string | undefined;
  for (const dimension of dimensions) {
    const value = input[dimension];
    const entries: unknown[] = Array.isArray(value) && value.length ? value : [value];
    decisions[dimension] = entries.map((item): Decision => {
      if (text(item)) return { question: dimension, answer: item, source: "spec" };
      if (record(item) && text(item.question)) {
        if (text(item.answer))
          return { question: item.question, answer: item.answer, source: text(item.source) ? item.source : "spec" };
        return { question: item.question, answer: "", source: "" };
      }
      const position = config.positions?.[dimension];
      return {
        question: dimension,
        answer: position ?? "",
        source: position ? `.pi/architecture.yaml#positions.${dimension}` : "",
      };
    });
    const open = decisions[dimension].filter((d) => !d.answer);
    scores[dimension] = open.length / entries.length;
    unresolved.push(...open.map((d) => `${dimension}: ${d.question}`));
    if (scores[dimension] > (config.dimension ?? 0.6)) {
      blocking ??= `${dimension}: ${open[0]?.question}`;
      failures.push(`unresolved ${dimension}: ${open.map((d) => d.question).join(", ")}`);
    }
  }
  const aggregate = Object.values(scores).reduce((a, b) => a + b, 0) / dimensions.length;
  if (aggregate > (config.aggregate ?? 0.4))
    failures.push(`aggregate ambiguity ${aggregate}: ${unresolved.join(", ")}`);
  return {
    minutes: input.minutes,
    parts,
    decisions,
    scores,
    aggregate,
    failures,
    nextQuestion: aggregate > (config.aggregate ?? 0.4) ? unresolved[0] : blocking,
  };
}

export function lintRules(content: string, limit = 80): string[] {
  const lines = content.trimEnd().split("\n");
  const warnings: string[] = [];
  if (lines.length > limit) warnings.push(`line limit ${limit} exceeded (${lines.length})`);
  let verify = false;
  for (const [i, line] of lines.entries()) {
    if (!/^\s*(?:[-*]|\d+\.)\s+/.test(line)) continue;
    if (/\bverify\s*:/i.test(line)) {
      verify = true;
      if (!/`[^`]+`\s*(?:→|=>)\s*\S/.test(line)) warnings.push(`${i + 1} expected a command and expected output`);
      continue;
    }
    if (!/\s(?:—|because|so that)\s+\S/i.test(line)) warnings.push(`${i + 1} missing inline reason`);
    if (/\b(?:never|must|always|do not)\b.*\b(?:write|put|create|format|name|run|use|commit|store)\b/i.test(line))
      warnings.push(`${i + 1} mechanical rule belongs in a check or hook`);
  }
  if (!verify) warnings.push("missing Verify command and expected outcome");
  return warnings;
}

export function readPolicy(root: string): GatePolicy {
  const file = join(root, ".pi/architecture.yaml");
  if (!existsSync(file)) return {};
  if (!lstatSync(file).isFile() || realpathSync(file) !== join(realpathSync(root), ".pi/architecture.yaml"))
    throw Error("architecture policy must be a local file");
  return policy(parse(readFileSync(file, "utf8"), { maxAliasCount: 10 }));
}

export function checkTree(root: string, config: GatePolicy): string[] {
  const errors: string[] = [];
  if (!config.lint && !config.maxBytes && !config.directories && !config.forbidden?.length) return errors;
  const base = realpathSync(root);
  if (config.lint) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const path = join(base, name);
      if (existsSync(path) && lstatSync(path).isFile())
        errors.push(...lintRules(readFileSync(path, "utf8"), config.lines).map((m) => `${name} ${m}`));
    }
  }
  if (!config.maxBytes && !config.directories && !config.forbidden?.length) return errors;
  const files = safeGitSyncOut(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: base })
    .split("\0")
    .filter(Boolean);
  const counts = new Map<string, number>();
  for (const file of [...new Set(files)].sort()) {
    if (file === ".pi/architecture.yaml") continue;
    const path = resolve(base, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || stat.isDirectory()) continue;
    for (const [dir, n] of Object.entries(config.directories ?? {})) {
      if (!file.startsWith(`${dir}/`)) continue;
      const count = (counts.get(dir) ?? 0) + 1;
      counts.set(dir, count);
      if (count > n) errors.push(`directories ${file} exceeds ${dir} limit ${n}`);
    }
    if (config.maxBytes && stat.size > config.maxBytes) {
      errors.push(`maxBytes ${file} exceeds ${config.maxBytes}`);
    }
    if (!config.forbidden?.length || !stat.isFile()) continue;
    if (!realpathSync(path).startsWith(base + sep)) throw Error("path outside workspace");
    if (stat.size > 16 * 1024 * 1024) {
      errors.push(`forbidden ${file} exceeds scan limit 16 MiB`);
      continue;
    }
    const body = readFileSync(path, "utf8");
    for (const pattern of config.forbidden)
      if (body.includes(pattern)) errors.push(`forbidden ${file} contains ${JSON.stringify(pattern)} (limit 0)`);
  }
  return errors;
}

export function beginGate(root: string | undefined, role: string, submitted?: unknown) {
  let spec = submitted;
  const config = root ? readPolicy(root) : {};
  const required = config.requireIntake && ["implementer", "debugger", "test-generator"].includes(role);
  if (required && spec === undefined) {
    const file = root && join(root, ".pi/intake.yaml");
    if (
      !file ||
      !root ||
      !existsSync(file) ||
      !lstatSync(file).isFile() ||
      realpathSync(file) !== join(realpathSync(root), ".pi/intake.yaml")
    )
      throw Error("WAIT: missing local .pi/intake.yaml");
    spec = parse(readFileSync(file, "utf8"), { maxAliasCount: 10 });
  }
  const intake = required || spec !== undefined ? evaluateIntake(spec, config) : undefined;
  const check = (errors: string[] = []) => {
    const failures = [...errors, ...(root ? checkTree(root, config) : [])];
    if (failures.length) throw Error(`WAIT: ${failures.join("; ")}`);
  };
  check(intake?.failures);
  return { intake, finish: () => check() };
}
