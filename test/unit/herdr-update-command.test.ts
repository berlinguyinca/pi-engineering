import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HERDR_USAGE,
  formatHerdrUpdateResult,
  herdrCompletions,
  herdrUpdateArgv,
  parseHerdrUpdateArgs,
  parseHerdrUpdateResult,
  runHerdrCommand,
} from "../../src/runtime/herdr/herdrUpdateCommand.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

test("parseHerdrUpdateArgs accepts --check, --os and repeated --host", () => {
  assert.deepEqual(parseHerdrUpdateArgs([]), { ok: true, check: false, os: false, hosts: [] });
  assert.deepEqual(
    parseHerdrUpdateArgs(["--check", "--os", "--host", "beast", "--host", "bigmac", "--host", "beast"]),
    {
      ok: true,
      check: true,
      os: true,
      hosts: ["beast", "bigmac"],
    },
  );
});

test("parseHerdrUpdateArgs rejects unknown flags, positional words and bad host values", () => {
  assert.deepEqual(parseHerdrUpdateArgs(["--force"]), { ok: false, error: "unknown option --force" });
  assert.deepEqual(parseHerdrUpdateArgs(["beast"]), { ok: false, error: "unknown option beast" });
  assert.equal(parseHerdrUpdateArgs(["--host"]).ok, false);
  assert.equal(parseHerdrUpdateArgs(["--host", "--check"]).ok, false, "a flag is not a host name");
  assert.equal(parseHerdrUpdateArgs(["--host", "a;rm -rf x"]).ok, false);
});

test("herdrUpdateArgv always ends with --json and keeps the flags", () => {
  assert.deepEqual(herdrUpdateArgv({ check: false, os: false, hosts: [] }), ["update", "--json"]);
  assert.deepEqual(herdrUpdateArgv({ check: true, os: true, hosts: ["a", "b"] }), [
    "update",
    "--check",
    "--os",
    "--host",
    "a",
    "--host",
    "b",
    "--json",
  ]);
});

test("parseHerdrUpdateResult reads the contract object and refuses anything else", () => {
  const r = parseHerdrUpdateResult(
    JSON.stringify({
      ok: true,
      check: false,
      revision: SHA,
      error: null,
      hosts: [{ host: "beast", status: "updated", restart_pending: false, herdr_restart_pending: true, detail: "x" }],
    }),
  );
  assert.ok(r);
  assert.equal(r.ok, true);
  assert.equal(r.revision, SHA);
  assert.equal(r.hosts[0]?.herdr_restart_pending, true);
  assert.equal(parseHerdrUpdateResult(""), null);
  assert.equal(parseHerdrUpdateResult("not json"), null);
  assert.equal(parseHerdrUpdateResult("[1,2]"), null);
  assert.equal(parseHerdrUpdateResult('{"ok":true}'), null, "hosts array is required");
  assert.ok(parseHerdrUpdateResult(`noise\n{"ok":false,"hosts":[]}\n`), "last line fallback");
});

test("formatHerdrUpdateResult: table, pending marks, revision, level", () => {
  const out = formatHerdrUpdateResult(
    {
      ok: true,
      check: false,
      revision: SHA,
      error: null,
      hosts: [
        { host: "beast", status: "updated", restart_pending: false, herdr_restart_pending: false, detail: "done" },
        {
          host: "bigmac",
          status: "staged",
          restart_pending: true,
          herdr_restart_pending: true,
          detail: "busy \u001b[31msessions",
        },
      ],
    },
    0,
  );
  assert.equal(out.level, "info");
  const lines = out.text.split("\n");
  assert.equal(lines[0], "herdr update: ok · revision 0123456789ab");
  assert.match(lines[1]!, /^host\s+status\s+pending\s+detail$/);
  assert.match(lines[2]!, /^beast\s+updated\s+-\s+done$/);
  assert.match(lines[3]!, /^bigmac\s+staged\s+restart\+herdr\s+busy sessions$/, "escape sequences are stripped");
  assert.match(out.text, /pending: restart = host restart pending/);
});

test("formatHerdrUpdateResult: not ok is a warning with the error; check mode says nothing changed", () => {
  const bad = formatHerdrUpdateResult(
    {
      ok: false,
      check: false,
      revision: null,
      error: "beast unreachable",
      hosts: [
        { host: "beast", status: "unreachable", restart_pending: false, herdr_restart_pending: false, detail: "" },
      ],
    },
    1,
  );
  assert.equal(bad.level, "warning");
  assert.match(bad.text, /NOT ok · revision unknown/);
  assert.match(bad.text, /error: beast unreachable/);
  assert.doesNotMatch(bad.text, /exited/);
  const check = formatHerdrUpdateResult({ ok: true, check: true, revision: SHA, error: null, hosts: [] }, 0);
  assert.match(check.text, /check mode, nothing was changed/);
  assert.match(check.text, /no hosts reported/);
  const mismatch = formatHerdrUpdateResult({ ok: true, check: false, revision: SHA, error: null, hosts: [] }, 1);
  assert.equal(mismatch.level, "warning", "exit 1 is not ok even if the JSON says ok");
  assert.match(mismatch.text, /herdr-eng exited 1/);
});

test("herdrCompletions returns full-line {value,label} items", () => {
  assert.deepEqual(herdrCompletions(""), [{ value: "update", label: "update" }]);
  assert.deepEqual(herdrCompletions("up"), [{ value: "update", label: "update" }]);
  assert.equal(herdrCompletions("zz"), null);
  const flags = herdrCompletions("update ");
  assert.deepEqual(
    flags?.map((i) => i.value),
    ["update --check", "update --os", "update --host"],
  );
  for (const i of flags ?? []) assert.equal(i.label, i.value);
  assert.deepEqual(
    herdrCompletions("update --check --")?.map((i) => i.value),
    ["update --check --os", "update --check --host"],
    "a used flag is not offered again",
  );
  assert.equal(herdrCompletions("update --host "), null, "a host name goes after --host");
  assert.equal(herdrCompletions("other --"), null);
});

test("runHerdrCommand: usage, unknown subcommand and unknown flag never run anything", async () => {
  const neverRun = { bin: "/nonexistent/herdr-eng-should-not-run", onStatus: () => assert.fail("must not start") };
  assert.deepEqual(await runHerdrCommand("", neverRun), { level: "info", text: HERDR_USAGE });
  const unknownSub = await runHerdrCommand("upgrade", neverRun);
  assert.equal(unknownSub.level, "warning");
  assert.match(unknownSub.text, /unknown subcommand upgrade\nusage: \/herdr update/);
  const unknownFlag = await runHerdrCommand("update --force", neverRun);
  assert.equal(unknownFlag.level, "warning");
  assert.equal(unknownFlag.text, `unknown option --force\n${HERDR_USAGE}`);
});

test("runHerdrCommand: a missing binary is an error that says so", async () => {
  const out = await runHerdrCommand("update", { bin: "/nonexistent/dir/herdr-eng" });
  assert.equal(out.level, "error");
  assert.match(out.text, /not found .*HERDR_ENG_BIN/);
});

test("resolveHerdrEng: HERDR_ENG_BIN, else the fleet install that updates refresh, else PATH", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { resolveHerdrEng } = await import("../../src/runtime/herdr/herdrUpdateCommand.ts");
  const home = mkdtempSync(join(tmpdir(), "herdr-home-"));
  try {
    assert.equal(resolveHerdrEng({ HOME: home }), "herdr-eng"); // no fleet install: PATH
    const bin = join(home, ".venvs", "herdr-engineering", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "herdr-eng"), "#!/bin/sh\n");
    assert.equal(resolveHerdrEng({ HOME: home }), "herdr-eng"); // present but not executable: PATH
    chmodSync(join(bin, "herdr-eng"), 0o755);
    assert.equal(resolveHerdrEng({ HOME: home }), join(bin, "herdr-eng")); // the fleet install beats PATH
    assert.equal(resolveHerdrEng({ HOME: home, HERDR_ENG_BIN: "/x/herdr-eng" }), "/x/herdr-eng"); // explicit wins
    assert.equal(resolveHerdrEng({}), "herdr-eng");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
