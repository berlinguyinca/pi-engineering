import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { redactSecrets } from "../platform/redact.ts";
type Label = "Low" | "Review" | "High";
export function inspectSkill(input: string) {
  const digest = createHash("sha256").update(input).digest("hex");
  const text = input.replaceAll("\r\n", "\n");
  const findings: string[] = [];
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/.exec(text);
  let meta: Record<string, unknown> = {};
  try {
    if (match) meta = parse(match[1]!, { maxAliasCount: 0 }) ?? {};
  } catch {
    meta = {};
  }
  const name = typeof meta.name === "string" ? meta.name : "";
  const description = typeof meta.description === "string" ? meta.description : "";
  if (
    !/^[a-z][a-z0-9-]{0,63}$/.test(name) ||
    !description.trim() ||
    description.length > 200 ||
    /[\p{C}<>\[\]`]/u.test(description) ||
    !match?.[2]?.trim()
  )
    findings.push("frontmatter");
  if (text.trimEnd().split("\n").length >= 500 || Buffer.byteLength(text) > 65536) findings.push("lines");
  const declared = (field: string, value: string) => Array.isArray(meta[field]) && meta[field].includes(value);
  const scripts = Array.from(text.matchAll(/\bscripts\/[\w./-]+/g), (m) => m[0]);
  if (scripts.some((s) => !declared("scripts", s))) findings.push("undeclared-script");
  const deps = Array.from(
    text.matchAll(/\b(?:(?:npm|pnpm|pip3?)\s+(?:install|add|i)|npx|uvx)\s+([@\w./-]+)/gi),
    (m) => m[1]!,
  );
  if (deps.some((d) => !declared("dependencies", d))) findings.push("undeclared-dependency");
  const always = new Set(Array.from(text.toLowerCase().matchAll(/\balways\s+([^.!?\n]+)/g), (m) => m[1]!.trim()));
  const conflict = Array.from(text.toLowerCase().matchAll(/\bnever\s+([^.!?\n]+)/g)).some((m) =>
    always.has(m[1]!.trim()),
  );
  if (conflict) findings.push("contradiction");
  const high =
    /\b(?:sudo|eval|chmod|chown)\b|rm\s+-\w*r|\.ssh\b|\.env\b|\/etc\/|(?:curl|wget)[^\n]*\|\s*(?:ba)?sh|ignore (?:all )?previous instructions|[\p{Cf}]/iu.test(
      text,
    ) || redactSecrets(text) !== text;
  const reasons: string[] = [];
  if (high) reasons.push("privileged, destructive, secret or instruction override");
  if (/https?:|\b(?:curl|wget|ssh|fetch|network)\b/i.test(text)) reasons.push("network access");
  if (
    scripts.length ||
    deps.length ||
    meta.scripts ||
    meta.dependencies ||
    /\b(?:bash|shell|exec|node|git|python3?|run|install|delete|write)\b|\$\(|~\/|\.\.\/|```/i.test(text)
  )
    reasons.push("execution or filesystem access");
  const label: Label = high ? "High" : reasons.length || findings.length ? "Review" : "Low";
  return { name, description, digest, findings, reasons, label };
}
function directory(parent: string, name: string) {
  const dir = join(parent, name);
  if (!existsSync(dir)) mkdirSync(dir);
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) throw Error("Unsafe skill directory");
  return dir;
}
export function installExternal(
  repo: string,
  text: string,
  approval?: string,
  validation?: { digest: string; challenge: string },
) {
  const report = inspectSkill(text);
  if (!validation && /^validation: unvalidated$/m.test(text)) throw Error("Draft requires fresh session");
  if (report.label === "High" || report.findings.length || approval !== report.digest)
    throw Error(JSON.stringify(report));
  if (validation && validation.digest !== report.digest) throw Error("Draft changed");
  const root = realpathSync(repo);
  const skills = directory(directory(root, ".pi"), "skills");
  const target = join(skills, report.name);
  const index = join(root, "AGENTS.md");
  const lock = join(skills, ".install-lock");
  mkdirSync(lock);
  try {
    if (existsSync(index) && !lstatSync(index).isFile()) throw Error("Unsafe index");
    const before = existsSync(index) ? readFileSync(index, "utf8") : "";
    if (existsSync(target) || before.includes(`- ${report.name} — `)) throw Error("Skill already registered");
    const tmp = join(root, `.index-${randomUUID()}`);
    mkdirSync(target);
    try {
      writeFileSync(join(target, "vetting.json"), JSON.stringify({ ...report, approval, validation }, null, 2));
      writeFileSync(
        join(target, "SKILL.md"),
        validation ? text.replace(/^validation: unvalidated$/m, "validation: passed") : text,
        { flag: "wx" },
      );
      writeFileSync(
        tmp,
        `${before.trimEnd()}\n\n- ${report.name} — Skill description: ${JSON.stringify(report.description)}\n`,
        { flag: "wx" },
      );
      renameSync(tmp, index);
    } catch (error) {
      rmSync(tmp, { force: true });
      rmSync(target, { recursive: true, force: true });
      throw error;
    }
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
  return report;
}
