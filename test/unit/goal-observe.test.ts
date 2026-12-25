import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadGoalConfig, parseGoalConfig } from "../../src/goal/config.ts";
import {
  CHECK_TAIL_BYTES,
  enclosingCheckout,
  sessionEvidence,
  treeFingerprint,
  verifierCheckRunner,
} from "../../src/goal/observe.ts";

const { signal } = new AbortController();
const temp = () => mkdtempSync(join(tmpdir(), "goal-observe-"));

describe("goal observations", () => {
  it("runs every check in order, with redacted, bounded output and the stored log", async () => {
    const cwd = temp();
    const stored: string[] = [];
    const run = verifierCheckRunner(async () => ({
      put: async (_category: string, id: string, content: string) => {
        stored.push(content);
        return { uri: `artifact://${id}` } as never;
      },
    }));
    const results = await run(
      cwd,
      ["echo one >> order; exit 3", "echo two >> order; echo password=hunter22222", "yes | head -c 20000; cat order"],
      signal,
    );
    assert.deepEqual(
      results.map((r) => r.exit_code),
      [3, 0, 0],
    );
    assert.match(results[2]?.tail as string, /one\ntwo/);
    assert.ok(Buffer.byteLength(results[2]?.tail as string) <= CHECK_TAIL_BYTES);
    assert.ok(!results[1]?.tail.includes("hunter22222"));
    assert.ok(results.every((r) => r.artifact_uri.startsWith("artifact://")) && stored.length === 3);
  });

  it("still reports a check when its log cannot be stored", async () => {
    const run = verifierCheckRunner(async () => ({ put: () => Promise.reject(new Error("disk full")) }));
    assert.deepEqual(
      (await run(temp(), ["exit 1", "true"], signal)).map((r) => [r.exit_code, r.artifact_uri]),
      [
        [1, ""],
        [0, ""],
      ],
    );
  });

  it("fingerprints commits, edits and new files, but not the runtime's own state", async () => {
    const cwd = temp();
    assert.equal(await treeFingerprint(cwd, signal), undefined, "not a repository");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd });
    git("init", "-q");
    writeFileSync(join(cwd, "a"), "1");
    git("add", "a");
    git("commit", "-qm", "a");
    const seen = new Set([await treeFingerprint(cwd, signal)]);
    mkdirSync(join(cwd, ".pi-eng"));
    writeFileSync(join(cwd, ".pi-eng", "x"), "1");
    seen.add(await treeFingerprint(cwd, signal));
    assert.equal(seen.size, 1);
    assert.ok(!seen.has(undefined));
    for (const [file, content] of [
      ["a", "2"],
      ["a", "3"],
      ["b", "1"],
    ] as const) {
      writeFileSync(join(cwd, file), content);
      seen.add(await treeFingerprint(cwd, signal));
    }
    git("add", "-A", "--", "a", "b");
    git("commit", "-qm", "b");
    seen.add(await treeFingerprint(cwd, signal));
    assert.equal(seen.size, 5);
  });

  it("finds the checkout without git, also for a linked worktree", () => {
    const top = realpathSync(temp());
    const deep = join(top, "a", "b");
    mkdirSync(deep, { recursive: true });
    assert.equal(enclosingCheckout(deep), deep);
    writeFileSync(join(top, ".git"), "gitdir: elsewhere");
    assert.equal(enclosingCheckout(deep), top);
  });

  it("takes the last assistant text and the newest tool results first", () => {
    const message = (role: string, text: string) => ({
      type: "message",
      message: { role, content: [{ type: "text", text }], toolName: "bash" },
    });
    const evidence = sessionEvidence([
      message("toolResult", "old"),
      message("assistant", "first"),
      { type: "custom" },
      message("toolResult", "new"),
      message("assistant", "last"),
    ]);
    assert.deepEqual(evidence, { assistant: "last", toolResults: ["bash:\nnew", "bash:\nold"] });
  });

  it("reads its settings and falls back, with a note, on invalid ones", async () => {
    const dir = temp();
    assert.deepEqual(await loadGoalConfig(dir), { config: { evaluatorModel: "", noProgressTurns: 3 }, notes: [] });
    writeFileSync(join(dir, "engineering.yaml"), 'goal:\n  evaluator_model: "p/some/id"\n  no_progress_turns: 5\n');
    assert.deepEqual((await loadGoalConfig(dir)).config, { evaluatorModel: "p/some/id", noProgressTurns: 5 });
    const bad = parseGoalConfig({ evaluator_model: "bare", no_progress_turns: 1 });
    assert.deepEqual([bad.config, bad.notes.length], [{ evaluatorModel: "", noProgressTurns: 3 }, 2]);
    assert.equal(parseGoalConfig([]).notes.length, 1);
  });
});
