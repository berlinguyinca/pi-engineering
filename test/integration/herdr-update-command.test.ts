/**
 * `/herdr update` end to end through the REAL extension: the registered command spawns a REAL executable standing in
 * for herdr-eng (a small node script written into a temp dir, found through HERDR_ENG_BIN), streams its stderr onto the
 * status line, clears it, and finishes with one notification. Completions are checked inside a real Pi session.
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import extension from "../../extensions/index.ts";
import { startPiSession } from "../support/piSession.ts";

type Command = {
  handler: (args: string, ctx: unknown) => Promise<void> | void;
  getArgumentCompletions?: (prefix: string) => unknown;
};

const SHA = "fedcba9876543210fedcba9876543210fedcba98";
const dir = mkdtempSync(join(tmpdir(), "herdr-eng-stub-"));
const previousBin = process.env.HERDR_ENG_BIN;
after(() => {
  if (previousBin === undefined) delete process.env.HERDR_ENG_BIN;
  else process.env.HERDR_ENG_BIN = previousBin;
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  delete process.env.HERDR_ENG_BIN;
});

/** A real executable: records its argv, prints progress on stderr (spaced out), then `stdout` and exits `code`. */
function writeStub(name: string, stdout: string, code: number): { bin: string; argvFile: string } {
  const bin = join(dir, name);
  const argvFile = join(dir, `${name}.argv.json`);
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  process.stderr.write("PLAY [update herdr fabric] beast\\n");
  await wait(40);
  process.stderr.write("TASK [herdr : stage new code] \\u001b[32mbigmac\\u001b[0m\\n");
  await wait(40);
  process.stdout.write(${JSON.stringify(stdout)});
  process.exit(${code});
})();
`,
  );
  chmodSync(bin, 0o755);
  return { bin, argvFile };
}

function loadHerdrCommand(): Command {
  const commands = new Map<string, Command>();
  const pi = {
    on: () => {},
    registerCommand: (name: string, options: Command) => commands.set(name, options),
    registerTool: () => {},
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerEntryRenderer: () => {},
    setModel: async () => false,
    events: { on: () => {}, emit: () => {} },
  };
  (extension as unknown as (api: unknown) => void)(pi);
  const command = commands.get("herdr");
  assert.ok(command, "the extension registers /herdr");
  return command;
}

function recordingCtx() {
  const notices: Array<{ text: string; level: string }> = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  const ctx = {
    cwd: dir,
    ui: {
      notify: (text: string, level = "info") => notices.push({ text, level }),
      setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
    },
  };
  return { ctx, notices, statuses };
}

const okResult = JSON.stringify({
  ok: true,
  check: false,
  revision: SHA,
  error: null,
  hosts: [
    { host: "beast", status: "updated", restart_pending: false, herdr_restart_pending: false, detail: "3 changed" },
    {
      host: "bigmac",
      status: "staged",
      restart_pending: false,
      herdr_restart_pending: true,
      detail: "2 sessions busy; restart waits",
    },
  ],
});

test("/herdr update runs herdr-eng with --json and the flags, streams progress, clears it, notifies once", async () => {
  const stub = writeStub("herdr-eng-ok", `${okResult}\n`, 0);
  process.env.HERDR_ENG_BIN = stub.bin;
  const { ctx, notices, statuses } = recordingCtx();
  await loadHerdrCommand().handler("update --os --host beast --host bigmac", ctx);

  const argv = JSON.parse(readFileSync(stub.argvFile, "utf8")) as string[];
  assert.deepEqual(argv, ["update", "--os", "--host", "beast", "--host", "bigmac", "--json"]);

  assert.ok(statuses.length >= 3, "a start status plus one per stderr line");
  assert.ok(statuses.every((s) => s.key === "herdr-update"));
  const shown = statuses.map((s) => s.text);
  assert.ok(shown.includes("herdr update · PLAY [update herdr fabric] beast"));
  assert.ok(shown.includes("herdr update · TASK [herdr : stage new code] bigmac"), "escapes stripped");
  assert.equal(statuses.at(-1)?.text, undefined, "the status is cleared at the end");

  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.level, "info");
  const lines = notices[0]!.text.split("\n");
  assert.equal(lines[0], "herdr update: ok · revision fedcba987654");
  assert.match(lines[2]!, /^beast\s+updated\s+-\s+3 changed$/);
  assert.match(lines[3]!, /^bigmac\s+staged\s+herdr\s+2 sessions busy; restart waits$/);
});

test("/herdr update --check that exits 1 with ok:false is a warning, not an error", async () => {
  const bad = JSON.stringify({
    ok: false,
    check: true,
    revision: SHA,
    error: "1 host unreachable",
    hosts: [
      {
        host: "beast",
        status: "planned",
        restart_pending: false,
        herdr_restart_pending: false,
        detail: "would update",
      },
      {
        host: "fry",
        status: "unreachable",
        restart_pending: false,
        herdr_restart_pending: false,
        detail: "ssh: timeout",
      },
    ],
  });
  const stub = writeStub("herdr-eng-notok", bad, 1);
  process.env.HERDR_ENG_BIN = stub.bin;
  const { ctx, notices, statuses } = recordingCtx();
  await loadHerdrCommand().handler("update --check", ctx);
  assert.deepEqual(JSON.parse(readFileSync(stub.argvFile, "utf8")), ["update", "--check", "--json"]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.level, "warning");
  assert.match(
    notices[0]!.text,
    /^herdr update --check: NOT ok · revision fedcba987654 · check mode, nothing was changed/,
  );
  assert.match(notices[0]!.text, /fry\s+unreachable\s+-\s+ssh: timeout/);
  assert.match(notices[0]!.text, /error: 1 host unreachable/);
  assert.equal(statuses.at(-1)?.text, undefined);
});

test("/herdr update with garbage on stdout is an error naming the exit code and the first stderr lines", async () => {
  const stub = writeStub("herdr-eng-garbage", "Traceback (most recent call last): boom\n", 2);
  process.env.HERDR_ENG_BIN = stub.bin;
  const { ctx, notices, statuses } = recordingCtx();
  await loadHerdrCommand().handler("update", ctx);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.level, "error");
  assert.match(notices[0]!.text, /herdr-eng \(exit 2\) did not print a JSON result \(stdout: Traceback/);
  assert.match(notices[0]!.text, /stderr:\n {2}PLAY \[update herdr fabric\] beast/);
  assert.equal(statuses.at(-1)?.text, undefined);
});

test("/herdr update with an unknown flag warns with usage and never starts the binary", async () => {
  const stub = writeStub("herdr-eng-unused", okResult, 0);
  process.env.HERDR_ENG_BIN = stub.bin;
  const { ctx, notices } = recordingCtx();
  await loadHerdrCommand().handler("update --reboot", ctx);
  assert.equal(existsSync(stub.argvFile), false, "the binary was not run");
  assert.deepEqual(notices, [
    { text: "unknown option --reboot\nusage: /herdr update [--check] [--os] [--host <host>]...", level: "warning" },
  ]);
  const usage = recordingCtx();
  await loadHerdrCommand().handler("", usage.ctx);
  assert.match(usage.notices[0]!.text, /^usage: \/herdr update/);
});

test("/herdr update with a missing binary says it was not found", async () => {
  process.env.HERDR_ENG_BIN = join(dir, "does-not-exist");
  const { ctx, notices, statuses } = recordingCtx();
  await loadHerdrCommand().handler("update", ctx);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.level, "error");
  assert.match(notices[0]!.text, /does-not-exist not found/);
  assert.equal(statuses.at(-1)?.text, undefined);
});

test("/herdr completions inside a real Pi session are items Pi's matcher can read", async () => {
  const pi = await startPiSession({ factories: [(api: never) => (extension as (api: never) => void)(api)] });
  try {
    assert.ok(pi.piCommands().includes("herdr"));
    const runner = pi.session.extensionRunner as unknown as { getCommand(n: string): Command | undefined };
    const complete = runner.getCommand("herdr")?.getArgumentCompletions;
    assert.ok(complete, "/herdr registers argument completions");
    for (const prefix of ["", "u", "update ", "update --", "update --check --h"]) {
      const items = (await complete(prefix)) as Array<{ value: string; label: string }> | null;
      assert.ok(items && items.length > 0, `suggestions for "${prefix}"`);
      for (const it of items) {
        assert.equal(typeof it.value, "string");
        assert.equal(typeof it.label, "string");
        assert.ok(it.value.startsWith(prefix), `"${it.value}" matches "${prefix}" (Pi's matcher)`);
      }
    }
    assert.deepEqual(await complete("u"), [{ value: "update", label: "update" }]);
    assert.deepEqual(
      ((await complete("update ")) as Array<{ value: string }>).map((i) => i.value),
      ["update --check", "update --os", "update --host"],
    );
    assert.equal(await complete("nope"), null);
  } finally {
    await pi.close();
  }
});

/** A real executable that is not the happy path: `body` is the node source run after the argv is recorded. */
function writeRawStub(name: string, body: string): string {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

test("a timed-out herdr-eng whose grandchild still holds stdout is stopped as a group and never hangs /herdr", async () => {
  const pidFile = join(dir, "grandchild.pid");
  const bin = writeRawStub(
    "hang",
    `const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
// like ansible-playbook/ssh: a grandchild that inherits stdout/stderr and outlives a killed parent
const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });
writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
process.stderr.write("TASK [stage] beast\\n");
process.on("SIGTERM", () => {});   // the parent ignores SIGTERM: only the group SIGKILL ends it
setInterval(() => {}, 1000);`,
  );
  const { runHerdrCommand } = await import("../../src/runtime/herdr/herdrUpdateCommand.ts");
  const started = Date.now();
  const out = await runHerdrCommand("update", { bin, timeoutMs: 300 });
  const took = Date.now() - started;
  assert.equal(out.level, "error");
  assert.match(out.text, /did not finish within/);
  assert.ok(took < 15_000, `settled in ${took} ms`);
  const gpid = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try {
      process.kill(gpid, 0);
      await new Promise((r) => setTimeout(r, 100));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, "the grandchild was stopped with its group");
});

test("a run killed by a signal after printing ok:true is reported as not ok", async () => {
  const ok = JSON.stringify({ ok: true, check: false, revision: SHA, error: null, hosts: [] });
  const bin = writeRawStub(
    "killed",
    `process.stdout.write(${JSON.stringify(ok)}, () => process.kill(process.pid, "SIGTERM"));`,
  );
  const { runHerdrCommand } = await import("../../src/runtime/herdr/herdrUpdateCommand.ts");
  const out = await runHerdrCommand("update", { bin });
  assert.equal(out.level, "warning");
  assert.match(out.text, /NOT ok/);
  assert.match(out.text, /killed by SIGTERM/);
});

test("completion ignores leading whitespace", async () => {
  const { herdrCompletions } = await import("../../src/runtime/herdr/herdrUpdateCommand.ts");
  const items = herdrCompletions("  update --ch") as Array<{ value: string }> | null;
  assert.ok(items?.some((i) => i.value === "  update --check")); // starts with the raw prefix, as Pi matches it
});
