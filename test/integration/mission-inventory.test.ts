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

async function list(...args: string[]) {
  let out = "";
  let err = "";
  const write = (text: string) => {
    out += text;
  };
  const error = (text: string) => {
    err += text;
  };
  const code = await runMissionsCommand(["list", ...args], { write, error });
  return { code, out, err };
}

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
      const rt = await EngineeringRuntime.open({
        cwd: root,
        workDir: join(root, ".pi-eng"),
        worker: new FakeWorkerExecutor({}),
      });
      runtimes.push(rt);
      rt.missionSupervisor!.stop();
      for (const kind of ["open", "ended"]) {
        rt.missionStore!.createMission({
          mission_id: `MSN-${kind}-${index}`,
          title: `${kind} ${index}`,
          goal: "g",
          user_request: "g",
          repository: root,
          base_ref: "",
          risk_profile: "low",
          workflow_class: "engineering",
        });
      }
      rt.missionStore!.transitionMission(`MSN-ended-${index}`, "CANCELED");
      await rt.missionStore!.flush();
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
