import { spawnSync } from "node:child_process";
import { constants, closeSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { Ledger } from "../src/ledger/Ledger.ts";
import { inspectSkill, installExternal } from "../src/skillpack/vetting.ts";
const [action, file, arg1, arg2, arg3, arg4] = process.argv.slice(2);
if (!file) throw Error("Expected action and file");
const repo = process.cwd();
if (action === "capture") {
  if (!arg1 || !arg2 || !arg3 || !arg4) throw Error("capture DRAFT LEDGER TASK_ID NAME DESCRIPTION");
  if (!lstatSync(arg1).isFile()) throw Error("Expected a batch ledger");
  const ledger = await Ledger.create(arg1);
  const events = ledger.events();
  const plan = events.find((e) => e.type === "batch.dispatched")?.payload;
  const proof = events.filter((e) => e.task_id === arg2 && e.type === "verification.completed").at(-1)?.payload;
  const task = Array.isArray(plan?.tasks) && plan.tasks.find((t) => t.id === arg2);
  const policy = plan?.proof as { checks?: { does: string; done: string; command: string[] }[] } | undefined;
  if (
    !task ||
    proof?.status !== "passed" ||
    !(proof.decision as { passed?: boolean })?.passed ||
    !policy?.checks?.length
  )
    throw Error("Requires a passing independent batch proof");
  const checks = policy.checks.map((c) => `- ${c.does}. Confirm ${c.done}. Check argv ${JSON.stringify(c.command)}`);
  const draft = `---\n${stringify({ name: arg3, description: arg4, validation: "unvalidated" })}---\n${task.task}\n\n${checks.join("\n")}\n`;
  const report = inspectSkill(draft);
  if (report.label === "High" || report.findings.includes("frontmatter")) throw Error("Revise unsafe draft inputs");
  writeFileSync(file, draft, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(report));
} else {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 65536) throw Error("Expected single regular file up to 64 KiB");
  const text = readFileSync(file, "utf8");
  const report = inspectSkill(text);
  if (action === "inspect") console.log(JSON.stringify(report));
  else if (action === "install") console.log(JSON.stringify(installExternal(repo, text, arg1)));
  else if (action === "test") {
    if (!arg1?.trim() || !arg2?.trim() || arg2.includes("\n") || arg1.includes(arg2))
      throw Error("test DRAFT CHALLENGE EXPECTED [REVIEW_DIGEST]");
    if (report.label === "High" || report.findings.length || arg3 !== report.digest)
      throw Error(JSON.stringify(report));
    const cwd = mkdtempSync(join(tmpdir(), "skill-challenge-"));
    try {
      writeFileSync(join(cwd, "SKILL.md"), text);
      const worker = fileURLToPath(new URL("./nightly-worker.ts", import.meta.url));
      const result = spawnSync(
        process.execPath,
        [
          worker,
          arg2,
          `Use the read tool to read SKILL.md and apply its workflow to this task. Reply only with the result on one line. Task: ${arg1}`,
          "SKILL.md",
        ],
        {
          cwd,
          env: {
            HOME: process.env.HOME,
            PATH: process.env.PATH,
            XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
            DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
          },
          timeout: 100000,
          encoding: "utf8",
          maxBuffer: 65536,
        },
      );
      const passed = result.status === 0 && !result.error && result.stdout.trim() === arg2;
      const fd = openSync(
        `${file}.results.jsonl`,
        constants.O_NOFOLLOW | constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY,
        0o600,
      );
      try {
        writeFileSync(
          fd,
          `${JSON.stringify({ digest: report.digest, challenge: arg1, status: passed ? "passed" : "failed", at: new Date().toISOString() })}\n`,
        );
      } finally {
        closeSync(fd);
      }
      if (!passed) throw Error("Fresh session failed. Draft remains unregistered.");
      console.log(JSON.stringify(installExternal(repo, text, arg3, { digest: report.digest, challenge: arg1 })));
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  } else throw Error("Expected capture, inspect, install or test");
}
