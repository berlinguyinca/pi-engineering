import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runMissionsCommand } from "../../src/orchestration/missionCancelCli.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { resolveStateRoot } from "../../src/runtime/isolation/stateDir.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";
import { oldMission, writeOldMissions } from "../support/oldMissions.ts";

async function missions(...args: string[]) {
  let out = "";
  let err = "";
  const write = (text: string) => {
    out += text;
  };
  const error = (text: string) => {
    err += text;
  };
  const code = await runMissionsCommand(args, { write, error });
  return { code, out, err };
}

const list = (...args: string[]) => missions("list", ...args);

function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map((entry) => join(entry.parentPath, entry.name))
      .map((file) => [file, readFileSync(file, "utf8")]),
  );
}

test("missions list without --store finds missions of every repository, beside a live session, writing nothing", async () => {
  const roots = ["a", "b"].map((name) => realpathSync(mkdtempSync(join(tmpdir(), `pi-inventory-${name}-`))));
  const runtimes: EngineeringRuntime[] = [];
  try {
    for (const [index, root] of roots.entries()) {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
      git("init", "-q");
      git("commit", "--allow-empty", "-qm", "init");
      await writeOldMissions(root, (store) => {
        for (const kind of ["open", "ended"])
          oldMission(store, root, `${kind} ${index}`, { mission_id: `MSN-${kind}-${index}` });
        store.transitionMission(`MSN-ended-${index}`, "CANCELED");
      });
      // Opening imports them into this machine's namespace.
      runtimes.push(
        await EngineeringRuntime.open({
          cwd: root,
          workDir: join(root, ".pi-eng"),
          worker: new FakeWorkerExecutor({}),
        }),
      );
    }
    // The second repository is gone; its mission must still be reported.
    await runtimes.pop()!.close();
    rmSync(roots[1]!, { recursive: true, force: true });

    const before = snapshot(resolveStateRoot());
    const text = await list();
    assert.equal(text.code, 0, text.err);
    assert.match(text.out, /MSN-open-0/);
    assert.match(text.out, /MSN-open-1/);
    assert.doesNotMatch(text.out, /MSN-ended/);
    assert.ok(text.out.includes(`${roots[1]}  (folder no longer exists)`), text.out);
    assert.ok(!text.out.includes(`${roots[0]}  (folder`), text.out);

    const all = JSON.parse((await list("--all", "--json")).out);
    const ids = all.missions.map((row: { missionId: string }) => row.missionId);
    for (const id of ["MSN-open-0", "MSN-ended-0", "MSN-open-1", "MSN-ended-1"]) assert.ok(ids.includes(id), id);

    // One mission is explained by its id alone, also when its repository is gone.
    const why = await missions("why", "MSN-open-1");
    assert.equal(why.code, 0, why.err);
    assert.match(why.out, /Mission MSN-open-1 \[NEW\] open 1/);
    const unknown = await missions("why", "MSN-nowhere");
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /no mission MSN-nowhere on this machine/);
    assert.deepEqual(snapshot(resolveStateRoot()), before);

    // A store that cannot be read makes the listing fail, not silently shorter.
    const broken = join(resolveStateRoot(), "worktrees", "broken");
    mkdirSync(join(broken, "events", "bad.jsonl"), { recursive: true });
    const partial = await list();
    assert.equal(partial.code, 1);
    assert.match(partial.err, /could not read .*broken/);
    assert.match(partial.out, /MSN-open-0/);
    rmSync(broken, { recursive: true, force: true });
  } finally {
    for (const rt of runtimes) await rt.close();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});
