/**
 * Primary worktree guard (one agent, one worktree — enforced).
 *
 * The AGENTS.md convention ("One agent, one worktree … MUST NOT run `git
 * checkout`, `git switch` or `git reset` in a directory it does not own")
 * existed only as prose until the 2026-10-20 augur incident: a long-running
 * session worked directly in the repository's PRIMARY checkout (the main /
 * production worktree), another session's uncommitted feature work was
 * destroyed when the first one force-switched branches there, and a mission
 * running in the same checkout planned against a base that kept moving.
 *
 * The guard blocks a session's own MUTATING tool calls against any git
 * repository's primary worktree (write/edit to a path in it, bash git
 * commands that change its state, bash redirects into it) and points the
 * model at the escape hatch: its own worktree. Read-only inspection and
 * worktree management (`git worktree add|remove|list|prune`) stay allowed —
 * that is how the session leaves. A session authorized for production ops
 * sets PI_ENG_PRIMARY=1 before starting.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  PrimaryWorktreeGuard,
  effectiveGitCwd,
  extractWriteTargets,
  isMutatingGitCommand,
  isPrimaryWorktree,
  mutatingGitLocations,
  mutatingGitSegment,
  resolvePrimaryWorktreeGuardConfig,
} from "../../src/guard/primaryWorktreeGuard.ts";

const exec = promisify(execFile);

// ── config resolution ────────────────────────────────────────────────────────

test("config: enabled by default, no primary authorization", () => {
  assert.deepEqual(resolvePrimaryWorktreeGuardConfig({}), {
    enabled: true,
    primarySession: false,
    branchTeardown: true,
  });
});

test("config: PI_ENG_BRANCH_TEARDOWN=0 refuses even a provably no-loss branch delete", () => {
  for (const off of ["0", "false", "off", "no"]) {
    assert.equal(resolvePrimaryWorktreeGuardConfig({ PI_ENG_BRANCH_TEARDOWN: off }).branchTeardown, false, off);
  }
  assert.equal(resolvePrimaryWorktreeGuardConfig({ PI_ENG_BRANCH_TEARDOWN: "1" }).branchTeardown, true);
});

test("config: PI_ENG_WORKTREE_GUARD=0 disables the guard", () => {
  for (const off of ["0", "false", "off", "no"]) {
    const cfg = resolvePrimaryWorktreeGuardConfig({ PI_ENG_WORKTREE_GUARD: off });
    assert.equal(cfg.enabled, false, off);
  }
  assert.equal(resolvePrimaryWorktreeGuardConfig({ PI_ENG_WORKTREE_GUARD: "1" }).enabled, true);
});

test("config: PI_ENG_PRIMARY authorizes the session for the primary checkout", () => {
  for (const on of ["1", "true", "yes", "on"]) {
    assert.equal(resolvePrimaryWorktreeGuardConfig({ PI_ENG_PRIMARY: on }).primarySession, true, on);
  }
  assert.equal(resolvePrimaryWorktreeGuardConfig({ PI_ENG_PRIMARY: "0" }).primarySession, false);
});

// ── bash write-target extraction ─────────────────────────────────────────────

test("extractWriteTargets: redirects and tee", () => {
  assert.deepEqual(extractWriteTargets("echo x >> AGENTS.md"), ["AGENTS.md"]);
  assert.deepEqual(extractWriteTargets("echo x > /tmp/out.log"), ["/tmp/out.log"]);
  assert.deepEqual(extractWriteTargets("cat a | tee b"), ["b"]);
  assert.deepEqual(extractWriteTargets("cat a | tee -a b"), ["b"]);
  assert.deepEqual(extractWriteTargets("echo one > a && echo two > b"), ["a", "b"]);
});

test("extractWriteTargets: sed -i and mv/cp destinations", () => {
  assert.deepEqual(extractWriteTargets("sed -i 's/a/b/' src/f.ts"), ["src/f.ts"]);
  assert.deepEqual(extractWriteTargets("cp a b"), ["b"]);
  assert.deepEqual(extractWriteTargets("mv old new"), ["new"]);
});

test("extractWriteTargets: no targets in read-only commands", () => {
  assert.deepEqual(extractWriteTargets("ls -la"), []);
  assert.deepEqual(extractWriteTargets("git status"), []);
  assert.deepEqual(extractWriteTargets("pytest -q tests/"), []);
  assert.deepEqual(extractWriteTargets("cat file | head -5"), []);
});

// ── mutating git command detection ───────────────────────────────────────────

test("isMutatingGitCommand: blocks commands that change checkout state", () => {
  for (const command of [
    "git commit -m x",
    "git commit",
    "git checkout main",
    "git checkout -f main",
    "git checkout -b feat/x",
    "git switch main",
    "git switch -c feat/x",
    "git reset --hard",
    "git merge origin/main",
    "git rebase main",
    "git cherry-pick abc123",
    "git am patch.eml",
    "git stash pop",
    "git stash apply",
    "git apply patch.diff",
    "git add -A",
    "git add src/a.py",
    "git rm src/a.py",
    "git restore src/a.py",
    "git update-ref refs/heads/x abc",
    "git tag v1.0",
    "git branch -d feat/x",
    "git branch -D feat/x",
    "git branch -d -v feat/x",
    "git branch -dv feat/x",
    "git branch -f feat/x origin/main",
    // Long write flags, not just their short forms.
    "git branch --delete feat/x",
    "git branch --force feat/x origin/main",
    "git branch -u origin/main feat/x",
    "git branch --set-upstream-to=origin/main feat/x",
    "git branch --unset-upstream",
    "git branch --edit-description feat/x",
    "git branch -cv feat/x feat/y",
    // A flag this list does not know, next to a name: fail closed.
    "git branch --some-new-flag feat/x",
    "git tag --cleanup=strip -a v1.0",
    "cd repo && git commit -m x",
    // Unknown verb at a real command position: fail closed in case git grows a
    // mutating verb this list predates.
    "git what",
    // Text the shell really EXECUTES is code, not a quoted argument: the
    // quote-awareness of #730 must not open this half.
    "sh -c 'git commit -m x'",
    "bash -l -c 'git push origin main'",
    'eval "git push origin main"',
    "echo a b | xargs git add",
    "timeout 30 git push origin main",
  ]) {
    assert.equal(isMutatingGitCommand(command), true, command);
  }
});

test("isMutatingGitCommand: allows read-only inspection and worktree management", () => {
  for (const command of [
    "git status",
    "git log --oneline -5",
    "git diff",
    "git show HEAD",
    "git fetch",
    "git rev-parse HEAD",
    "git branch",
    "git branch --list",
    "git branch --list feat/*",
    "git branch -a",
    "git branch -r",
    "git branch -vv",
    "git tag -l v*",
    "git tag --list",
    'git tag --list "v*"',
    "git tag --sort=-creatordate",
    // Listing filters. The first version of this check looked for the letters
    // d/f/m/c in any flag, so `--merged` (m, d), `--contains` (c) and
    // `--format` (f, m) read as a delete or a create — refusing the ordinary
    // way a session asks which of its branches are already in the base.
    "git branch --list --merged origin/main",
    "git branch --merged origin/main",
    "git branch --no-merged origin/main",
    "git branch --contains 1a2b3c4",
    "git branch --points-at HEAD",
    "git branch --show-current",
    "git branch -av",
    "git branch -vv --no-merged origin/main",
    "git branch --all --sort=-committerdate --color=always",
    "git branch --format='%(refname:short) %(upstream:track)'",
    // A format VALUE that starts with a dash is a value, not a flag.
    'git branch --format="-%(upstream:track)"',
    "git tag --contains 1a2b3c4",
    "git tag --merged origin/main",
    "git tag -v v1.0",
    "git remote -v",
    "git ls-files",
    "git worktree add /tmp/wt -b feat/x",
    "git worktree remove /tmp/wt",
    "git worktree list",
    "git worktree prune",
    "gh pr checks 168",
    // #730: a quoted argument is data. The old rule blocked these because a quoted
    // span could be `sh -c 'git commit'` — the executed-argument list above is what
    // covers that case now, by name, instead of blocking documentation about git.
    'grep -n "git push" README.md',
    'echo "git push origin main"',
    "printf '%s' 'git reset --hard'",
  ]) {
    assert.equal(isMutatingGitCommand(command), false, command);
  }
});

// ── inspection verbs that were in neither list, so they failed closed ───────

test("isMutatingGitCommand: object and ref inspection is read-only", () => {
  // Every verb here was refused in a live session as if it changed the primary
  // checkout: it is neither in READ_ONLY_VERBS nor MUTATING_VERBS, and an
  // unknown verb at a command position fails closed. The command that gave it
  // away was `git ls-remote --heads origin` — asking what upstream holds, while
  // the session was trying to recover the worktree it had just removed.
  for (const command of [
    "git ls-remote --heads origin",
    "git -C /repo ls-remote origin refs/heads/main",
    "git rev-list --count origin/main..HEAD",
    "git cat-file -p 524176f18392",
    "git ls-tree -r HEAD src",
    "git ls-files --others",
    "git show-ref --heads",
    "git merge-base --is-ancestor HEAD origin/main",
    "git for-each-ref --format=%(refname) refs/heads",
    "git reflog",
    "git reflog show HEAD",
    "git name-rev 524176f18392",
    "git grep TODO src",
    "git annotate src/a.py",
    "git cherry origin/main HEAD",
    "git whatchanged -1",
    "git verify-commit 524176f18392",
    "git verify-tag v0.2.0",
    "git verify-pack -v .git/objects/pack/pack.idx",
    "git count-objects -v",
    "git remote",
    "git remote show origin",
    "git remote get-url origin",
    "git remote update origin",
  ]) {
    assert.equal(isMutatingGitCommand(command), false, command);
  }
});

test("isMutatingGitCommand: the write subcommands of read-only verbs still block", () => {
  for (const command of [
    "git reflog delete HEAD@{0}",
    "git reflog expire --expire=now --all",
    "git for-each-ref --stdin --delete",
    "git for-each-ref --create-reflog",
    "git branch -D feat/x",
    "git tag -d v1.0",
    // Tag writes that the "a flag means it is a listing" rule read as harmless:
    // an annotated/signed tag creation and a forced move both write a ref.
    "git tag -a v1.0 -m release",
    "git tag --annotate v1.0 --message release",
    "git tag -s v1.0",
    "git tag -f v1.0 HEAD",
    "git tag --delete v1.0",
    "git tag v1.0 HEAD",
    "git stash drop",
    "git config user.email a@b.c",
    "git remote set-url origin https://evil.example/repo",
    "git remote remove origin",
    "git remote rename origin upstream",
    "git remote prune origin",
  ]) {
    assert.equal(isMutatingGitCommand(command), true, command);
  }
});

// ── which half of a compound command tripped ────────────────────────────────

test("mutatingGitSegment: names the segment that blocks, not the whole command", () => {
  // The exact shape that stranded a live session: the allowed `worktree` half
  // chained to the blocked `branch -D` half. The refusal was correct; the
  // reason pointed at neither half, so the session re-ran the same mix four
  // times before reaching for `--git-dir` to get around it.
  const command =
    "git -C /repo worktree remove --force /repo-wt && git -C /repo branch -D fix/x && git -C /repo worktree list";
  const culprit = mutatingGitSegment(command);
  assert.equal(culprit?.verb, "branch", command);
  assert.match(culprit?.segment ?? "", /branch -D fix\/x/);
  assert.ok(!culprit!.segment.includes("worktree remove"), "the allowed half is not the culprit");

  // An allowed compound command has no culprit at all.
  assert.equal(mutatingGitSegment("git -C /repo worktree remove --force /repo-wt && git -C /repo worktree list"), null);
  assert.equal(mutatingGitSegment("git -C /repo ls-remote --heads origin && git -C /repo log --oneline -3"), null);

  // The first offender wins; unknown verbs at a command position still count.
  assert.equal(mutatingGitSegment("git commit -m x && git push origin main")?.verb, "commit");
  assert.equal(mutatingGitSegment("git status && git what")?.verb, "what");
});

test("guard: the block reason names the segment that tripped", async () => {
  const guard = guardFor(async (root) => root === "/repo", {}, "/repo");
  const blocked = await guard.onToolCall("bash", {
    command: "git worktree remove --force /repo-wt && git branch -D fix/x",
  });
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /Culprit segment/u);
  assert.match(blocked?.reason ?? "", /branch -D fix\/x/u);
  assert.match(blocked?.reason ?? "", /run the allowed parts/u);
  // The standing escape hatches are still spelled out.
  assert.match(blocked?.reason ?? "", /worktree add/i);
  assert.match(blocked?.reason ?? "", /PI_ENG_PRIMARY/);
});

test("guard: inspection commands run in the primary checkout", async () => {
  const guard = guardFor(async (root) => root === "/repo", {}, "/repo");
  for (const command of [
    "git ls-remote --heads origin",
    "git rev-list --count origin/main..HEAD",
    "git for-each-ref refs/heads",
    "git reflog",
    "git worktree remove --force /repo-wt && git worktree list",
  ]) {
    assert.equal(await guard.onToolCall("bash", { command }), undefined, command);
  }
});

// ── the word `git` inside a larger word is not an invocation ────────────────

test("isMutatingGitCommand: a word that merely contains `git` is not an invocation", () => {
  // All three were blocked in a live session, where the guard read the NEXT
  // word as the git verb (`--jq`, `/tmp/shaltest2`, `origin/main`) and called
  // the command mutating. The third is the worktree command the block message
  // itself tells the model to run, rejected because its branch name contained
  // `-git-`.
  for (const command of [
    "gh api repos/o/r/git/refs/tags/v0.2.0 --jq .object.sha",
    "rm -f /tmp/dbg.mjs /tmp/stable-verify.git /tmp/shaltest2",
    "git worktree add /repo-wt -b fix/primary-guard-git-token-matching origin/main",
    "ls .github/workflows",
    "grep -r github README.md",
    "cp /tmp/a.git /tmp/b.git",
    // The word `git` in prose, with a following word that is not a git verb:
    // this separator line was blocked in a live session (verb "what").
    'echo "--- git: what is 524176f18392 ---"',
    'echo "the git command failed"',
    "echo git status was clean",
  ]) {
    assert.equal(isMutatingGitCommand(command), false, command);
  }
});

test("isMutatingGitCommand: quoted and pathed git invocations stay detected", () => {
  for (const command of [
    "/usr/bin/git commit -m x",
    "./git commit -m x",
    "sh -c 'git commit -m x'",
    "echo $(git push origin main)",
    "for f in a b; do git add $f; done",
  ]) {
    assert.equal(isMutatingGitCommand(command), true, command);
  }
});

// ── effective git cwd ────────────────────────────────────────────────────────

test("effectiveGitCwd: session cwd by default, cd and git -C override", () => {
  assert.equal(effectiveGitCwd("git commit -m x", "/session"), "/session");
  assert.equal(effectiveGitCwd("cd /other && git commit -m x", "/session"), "/other");
  assert.equal(effectiveGitCwd("git -C /other commit -m x", "/session"), "/other");
  assert.equal(effectiveGitCwd("cd /a && git -C /b commit", "/session"), "/b");
});

test("effectiveGitCwd: --git-dir and --work-tree name the checkout", () => {
  // `--git-dir` is the way around `-C`. A session refused `git -C <primary>
  // branch -D x` reached for `git --git-dir=<primary>/.git branch -D x` and got
  // through, which is not a hole the guard should be surprised by.
  assert.equal(effectiveGitCwd("git --git-dir=/repo/.git branch -D feat/x", "/session"), "/repo");
  assert.equal(effectiveGitCwd("git --git-dir /repo/.git push origin main", "/session"), "/repo");
  assert.equal(effectiveGitCwd("git -C /elsewhere --work-tree=/repo add -A", "/session"), "/repo");
  assert.equal(effectiveGitCwd("git --work-tree=/repo --git-dir=/r/.git commit -m x", "/session"), "/repo");
  // A relative value resolves against the directory the segment runs in.
  assert.equal(effectiveGitCwd("cd /work && git --git-dir=.git commit -m x", "/session"), "/work");
  // A linked worktree's git dir stays inside the primary tree: fail closed.
  assert.equal(
    effectiveGitCwd("git --git-dir=/repo/.git/worktrees/wt1 commit", "/session"),
    "/repo/.git/worktrees/wt1",
  );
});

test("mutatingGitLocations: each segment is judged where it runs", () => {
  // The last step of a session's work, refused twice in a live session —
  // including the push that would have published the guard fix itself. Under
  // the whole-command view the tail's `-C` won and the push looked like a
  // primary-checkout mutation.
  const command = "cd /wt && git push -u origin fix/x && git -C /repo log --oneline -3";
  const locations = mutatingGitLocations(command, "/session");
  assert.deepEqual(
    locations.map((l) => [l.verb, l.cwd]),
    [["push", "/wt"]],
    command,
  );

  // A mutating segment in the primary is still found, whatever the other
  // segments do, and a `cd` carries across segments as the shell carries it.
  assert.deepEqual(
    mutatingGitLocations("git -C /wt commit -m x && cd /repo && git commit -m y", "/session").map((l) => l.cwd),
    ["/wt", "/repo"],
  );
  assert.deepEqual(
    mutatingGitLocations("git --git-dir=/repo/.git branch -D feat/x", "/session").map((l) => [l.verb, l.cwd]),
    [["branch", "/repo"]],
  );
  assert.deepEqual(mutatingGitLocations("git status && git ls-remote --heads origin", "/session"), []);
});

test("effectiveGitCwd: `~` and `$VAR` name the directory the way the shell names it", () => {
  // Refused in a live session twice on 2026-10-30: `cd ~/pi-eng-x && git add …`
  // resolved to `<session cwd>/~/pi-eng-x`, matched no worktree, fell back to the
  // session directory, and the guard accused a linked worktree of being the
  // primary checkout. The absolute-path form of the same command passed.
  const env = { HOME: "/home/u", WT: "/home/u/wt" };
  assert.equal(effectiveGitCwd("cd ~/wt && git commit -m x", "/home/u/IdeaProjects", env), "/home/u/wt");
  assert.equal(effectiveGitCwd("cd $HOME/wt && git commit -m x", "/home/u/IdeaProjects", env), "/home/u/wt");
  assert.equal(effectiveGitCwd("cd ${WT} && git commit -m x", "/home/u/IdeaProjects", env), "/home/u/wt");
  assert.equal(effectiveGitCwd("cd ~ && git commit -m x", "/home/u/IdeaProjects", env), "/home/u");
  assert.equal(effectiveGitCwd('git -C "$WT" commit -m x', "/session", env), "/home/u/wt");
  assert.equal(effectiveGitCwd("git -C $WT commit -m x", "/session", env), "/home/u/wt");
  assert.equal(effectiveGitCwd("git -C ~/wt commit -m x", "/session", env), "/home/u/wt");
  assert.equal(effectiveGitCwd("git --work-tree=~/wt --git-dir=~/wt/.git add -A", "/session", env), "/home/u/wt");
  // A `cd` that expands still carries into the later segments, as the shell does.
  assert.deepEqual(
    mutatingGitLocations("cd ~/wt && git push -u origin fix/x && git -C ~/other log", "/home/u/IdeaProjects", env).map(
      (l) => l.cwd,
    ),
    ["/home/u/wt"],
  );
});

test("an unresolvable directory is marked unresolved, not blamed on the session cwd", () => {
  // A path this process cannot expand is not evidence that the command targets
  // the primary checkout. Saying so was what sent a session re-running the same
  // tilde form; the verdict must fail closed AND name the real problem.
  const env = { HOME: "/home/u" };
  const missing = mutatingGitLocations('git -C "$WT" commit -m x', "/home/u/IdeaProjects", env);
  assert.deepEqual(
    missing.map((l) => [l.verb, l.cwdUnresolved]),
    [["commit", true]],
  );
  assert.equal(
    mutatingGitLocations("cd ~/wt && git commit -m x", "/home/u/IdeaProjects", env)[0]?.cwdUnresolved,
    false,
    "an expanded path is not unresolved",
  );
  // Command substitution is a command, not a value: it cannot name a directory.
  assert.equal(mutatingGitLocations("git -C $(pwd) commit -m x", "/session", env)[0]?.cwdUnresolved, true);
  // `$"…"` and `$'…'` are quoted words (locale translation, ANSI-C quoting), not
  // variables: the flag still names a checkout, so it cannot slip past the
  // directory resolution the way a bare `$VAR` does.
  assert.equal(mutatingGitLocations('git $"-C" /repo branch -D feat/x', "/session", env)[0]?.cwd, "/repo");
  assert.equal(mutatingGitLocations("git $'-C' /repo commit -m x", "/session", env)[0]?.cwd, "/repo");
  // A single-quoted variable is a literal directory name under the cwd, so the
  // path is resolvable as written and stays resolved (fail closed, correctly).
  assert.equal(
    mutatingGitLocations("git -C '$WT' commit -m x", "/session", env)[0]?.cwdUnresolved,
    false,
    "a single-quoted path is literal, not unexpanded",
  );
});

test("guard: a push in the session's own worktree is not a primary mutation", async () => {
  const guard = guardFor(async (root) => root === "/repo", {}, "/wt");
  assert.equal(
    await guard.onToolCall("bash", { command: "cd /wt && git push -u origin fix/x && git -C /repo log --oneline -3" }),
    undefined,
  );
  // The same push aimed at the primary checkout's branch is still refused.
  const blocked = await guard.onToolCall("bash", { command: "git -C /repo push origin main" });
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /Culprit segment/u);
});

test("guard: a write is judged where its own segment runs", async () => {
  const guard = guardFor(async (root) => root === "/repo", {}, "/wt");
  // The redirect lands in the session's worktree; only the LATER step names the
  // primary checkout. Judged against that later directory, the write looked like
  // a primary-checkout edit.
  assert.equal(
    await guard.onToolCall("bash", { command: "cd /wt && echo x > notes.md && git -C /repo log --oneline" }),
    undefined,
  );
  // The same redirect aimed at the primary checkout is still refused.
  assert.equal((await guard.onToolCall("bash", { command: "cd /wt && echo x > ../repo/notes.md" }))?.block, true);
});

// ── guard verdicts (injected primary checker: no git needed) ────────────────

function guardFor(
  isPrimary: (root: string) => boolean | Promise<boolean>,
  env: NodeJS.ProcessEnv = {},
  sessionCwd = "/session",
) {
  // The same environment that configures the guard is what expands `~` and
  // `$VAR` in the paths it judges.
  return new PrimaryWorktreeGuard(sessionCwd, resolvePrimaryWorktreeGuardConfig(env), { isPrimary, env });
}

test("guard: an unexpanded path refuses with its own reason, not a false primary accusation", async () => {
  const isPrimary = (dir: string) => dir === "/home/u/primary";
  const guard = guardFor(isPrimary, { HOME: "/home/u", WT: "/home/u/wt" }, "/home/u/IdeaProjects");

  // `$WT` expands: the command runs in a linked worktree, so it is allowed.
  assert.equal(await guard.onToolCall("bash", { command: 'git -C "$WT" commit -m x' }), undefined);
  assert.equal(await guard.onToolCall("bash", { command: "cd ~/wt && git commit -m x" }), undefined);

  // The same command naming a variable this process does not have is refused —
  // but the reason says the directory is unresolvable instead of accusing the
  // session directory of being the primary checkout.
  const unresolvable = guardFor(isPrimary, { HOME: "/home/u" }, "/home/u/IdeaProjects");
  const blocked = await unresolvable.onToolCall("bash", { command: 'git -C "$WT" commit -m x' });
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /cannot resolve the directory/iu);
  assert.doesNotMatch(blocked?.reason ?? "", /targets the PRIMARY checkout/iu);
  assert.match(blocked?.reason ?? "", /restate/iu);

  // A command substitution cannot name a directory either: refused, same reason.
  const substituted = await guard.onToolCall("bash", { command: "git -C $(pwd) commit -m x" });
  assert.equal(substituted?.block, true);
  assert.match(substituted?.reason ?? "", /cannot resolve the directory/iu);

  // Reading is unaffected: an unexpanded path in a read-only verb runs.
  assert.equal(await guard.onToolCall("bash", { command: 'git -C "$WT" log --oneline -3' }), undefined);
});

test("guard: write/edit into the primary checkout is blocked with an actionable reason", async () => {
  const guard = guardFor(async () => true);
  const blocked = await guard.onToolCall("write", { path: "/repo/src/a.py", content: "x" });
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /PRIMARY checkout/i);
  assert.match(blocked?.reason ?? "", /worktree add/i);
  assert.match(blocked?.reason ?? "", /PI_ENG_PRIMARY/);
  assert.equal((await guard.onToolCall("edit", { path: "/repo/src/a.py", edits: [] }))?.block, true);
});

test("guard: write into a linked worktree or outside any repo is allowed", async () => {
  const byPath = new Map([
    ["/repo", true],
    ["/repo-wt", false],
    ["/tmp", false],
  ]);
  const guard = guardFor((p) => byPath.get(p.split("/").slice(0, 2).join("/")) ?? false);
  assert.equal(await guard.onToolCall("write", { path: "/repo-wt/src/a.py", content: "x" }), undefined);
  assert.equal(await guard.onToolCall("write", { path: "/tmp/scratch.txt", content: "x" }), undefined);
});

test("guard: mutating git commands are blocked only when run in the primary checkout", async () => {
  const guard = guardFor(async (root) => root === "/repo", {}, "/repo");
  assert.equal((await guard.onToolCall("bash", { command: "git commit -m x" }))?.block, true);
  assert.equal((await guard.onToolCall("bash", { command: "git checkout -f main" }))?.block, true);
  assert.equal(await guard.onToolCall("bash", { command: "cd /repo-wt && git commit -m x" }), undefined);
  // Read-only git and worktree management stay allowed in the primary.
  assert.equal(await guard.onToolCall("bash", { command: "git status" }), undefined);
  assert.equal(await guard.onToolCall("bash", { command: "git log --oneline -3" }), undefined);
  assert.equal(
    await guard.onToolCall("bash", { command: "git worktree add /repo-wt -b feat/x origin/main" }),
    undefined,
  );
});

test("guard: commands that merely mention `git` run in the primary checkout", async () => {
  const guard = guardFor(async (root) => root === "/repo", {}, "/repo");
  for (const command of [
    "gh api repos/o/r/git/refs/tags/v0.2.0 --jq .object.sha",
    "rm -f /tmp/stable-verify.git",
    "git worktree add /repo-wt -b fix/primary-guard-git-token-matching origin/main",
    'echo "--- git: what is 524176f18392 ---"',
  ]) {
    assert.equal(await guard.onToolCall("bash", { command }), undefined, command);
  }
});

test("guard: redirects into the primary checkout are blocked, redirects elsewhere allowed", async () => {
  const guard = guardFor(async (root) => root === "/repo");
  assert.equal((await guard.onToolCall("bash", { command: "echo x >> /repo/AGENTS.md" }))?.block, true);
  assert.equal((await guard.onToolCall("bash", { command: "cd /repo && echo x >> AGENTS.md" }))?.block, true);
  assert.equal(await guard.onToolCall("bash", { command: "echo x >> /tmp/log.txt" }), undefined);
  assert.equal(await guard.onToolCall("bash", { command: "cd /repo-wt && echo x >> notes.md" }), undefined);
});

test("guard: PI_ENG_PRIMARY=1 and a disabled guard allow everything", async () => {
  const primary = guardFor(async () => true, { PI_ENG_PRIMARY: "1" });
  assert.equal(await primary.onToolCall("write", { path: "/repo/src/a.py", content: "x" }), undefined);
  assert.equal(await primary.onToolCall("bash", { command: "git commit -m x" }), undefined);
  const off = guardFor(async () => true, { PI_ENG_WORKTREE_GUARD: "0" });
  assert.equal(await off.onToolCall("write", { path: "/repo/src/a.py", content: "x" }), undefined);
});

test("guard: read-only tools are never blocked", async () => {
  const guard = guardFor(async () => true);
  assert.equal(await guard.onToolCall("read", { path: "/repo/src/a.py" }), undefined);
  assert.equal(await guard.onToolCall("bash", { command: "cat /repo/src/a.py" }), undefined);
});

// ── real git: primary vs linked worktree detection ──────────────────────────

async function scratchRepoWithWorktree(): Promise<{
  primary: string;
  linked: string;
  cleanup: () => void;
}> {
  const base = mkdtempSync(join(tmpdir(), "pwg-"));
  const primary = join(base, "repo");
  mkdirSync(primary, { recursive: true });
  writeFileSync(join(primary, "a.txt"), "x");
  await exec("git", ["init", "-q", primary]);
  await exec("git", ["-C", primary, "config", "user.email", "t@example.invalid"]);
  await exec("git", ["-C", primary, "config", "user.name", "t"]);
  await exec("git", ["-C", primary, "add", "-A"]);
  await exec("git", ["-C", primary, "commit", "-qm", "init"]);
  const linked = join(base, "repo-wt");
  await exec("git", ["-C", primary, "worktree", "add", "-q", linked, "-b", "feat/x"]);
  return { primary, linked, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test("isPrimaryWorktree: true for the main checkout, false for linked worktrees and non-git dirs", async () => {
  const { primary, linked, cleanup } = await scratchRepoWithWorktree();
  try {
    assert.equal(await isPrimaryWorktree(primary), true);
    assert.equal(await isPrimaryWorktree(join(primary, "src")), true, "nested path resolves to the root");
    assert.equal(await isPrimaryWorktree(linked), false);
    assert.equal(await isPrimaryWorktree("/tmp"), false);
  } finally {
    cleanup();
  }
});

test("guard end-to-end on a real repo: primary blocked, own worktree allowed", async () => {
  const { primary, linked, cleanup } = await scratchRepoWithWorktree();
  try {
    const guard = new PrimaryWorktreeGuard(primary);
    assert.equal((await guard.onToolCall("write", { path: join(primary, "a.txt"), content: "y" }))?.block, true);
    assert.equal((await guard.onToolCall("bash", { command: "git commit -m x" }))?.block, true);
    const sessionInWorktree = new PrimaryWorktreeGuard(linked);
    assert.equal(await sessionInWorktree.onToolCall("write", { path: join(linked, "a.txt"), content: "y" }), undefined);
    assert.equal(await sessionInWorktree.onToolCall("bash", { command: "git commit -m x" }), undefined);
    assert.equal(
      (await sessionInWorktree.onToolCall("bash", { command: `cd ${primary} && git commit -m x` }))?.block,
      true,
    );
  } finally {
    cleanup();
  }
});

// ── branch teardown: the convention's end-of-life step ───────────────────────

/**
 * A repository in the shape a finished session leaves: `feat/x` carries a
 * commit, squash-merged into `main` so the branch's own commits stay ahead of
 * the base while its content is entirely in it, and its worktree still checked
 * out (callers remove it when the session is done).
 */
async function repoWithSessionBranch(): Promise<{ primary: string; linked: string; cleanup: () => void }> {
  const repo = await scratchRepoWithWorktree();
  writeFileSync(join(repo.linked, "feat.txt"), "work");
  await exec("git", ["-C", repo.linked, "add", "-A"]);
  await exec("git", ["-C", repo.linked, "commit", "-qm", "feat"]);
  await exec("git", ["-C", repo.primary, "merge", "--squash", "feat/x"]);
  await exec("git", ["-C", repo.primary, "commit", "-qm", "feat (squash)"]);
  return repo;
}

test("guard: deleting the session's merged branch is allowed once nothing holds it", async () => {
  const { primary, linked, cleanup } = await repoWithSessionBranch();
  try {
    // While the worktree holds the branch, deleting it is not teardown — it is
    // someone else's checkout disappearing.
    const guard = new PrimaryWorktreeGuard(primary);
    const checkedOut = await guard.onToolCall("bash", { command: `git -C ${primary} branch -D feat/x` });
    assert.equal(checkedOut?.block, true);
    assert.match(checkedOut?.reason ?? "", /not checked out in any worktree/u);

    await exec("git", ["-C", primary, "worktree", "remove", "--force", linked]);
    // Same command, now provably no-loss. The session's cwd is the primary
    // because removing its own worktree left it nowhere else — the exact state
    // this allowance exists for.
    const stranded = new PrimaryWorktreeGuard(linked);
    assert.equal(await stranded.onToolCall("bash", { command: `git -C ${primary} branch -D feat/x` }), undefined);
    // The allowance is for real local branches: a name that resolves to nothing
    // (already deleted, a remote-tracking ref, a typo) is refused, not waved
    // through because the proof came back empty.
    for (const command of [
      `git -C ${primary} branch -D feat/never-existed`,
      `git -C ${primary} branch -D refs/remotes/origin/main`,
    ]) {
      assert.equal((await stranded.onToolCall("bash", { command }))?.block, true, command);
    }
  } finally {
    cleanup();
  }
});

test("guard: an unmerged branch delete stays blocked, and says what would make it safe", async () => {
  const { primary, linked, cleanup } = await repoWithSessionBranch();
  try {
    // Work committed after the squash: the branch is no longer patch-equivalent.
    await exec("git", ["-C", linked, "commit", "-qm", "more work", "--allow-empty"]);
    await exec("git", ["-C", primary, "worktree", "remove", "--force", linked]);
    const guard = new PrimaryWorktreeGuard(linked);
    const blocked = await guard.onToolCall("bash", { command: `git -C ${primary} branch -D feat/x` });
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /provably loses nothing/u);
    assert.match(blocked?.reason ?? "", /patch-equivalent/u);

    // One unsafe name poisons the whole delete.
    await exec("git", ["-C", primary, "branch", "feat/safe"]);
    const mixed = await guard.onToolCall("bash", { command: `git -C ${primary} branch -D feat/safe feat/x` });
    assert.equal(mixed?.block, true);

    // `PI_ENG_BRANCH_TEARDOWN=0` refuses even the provable one.
    const strict = new PrimaryWorktreeGuard(linked, resolvePrimaryWorktreeGuardConfig({ PI_ENG_BRANCH_TEARDOWN: "0" }));
    assert.equal((await strict.onToolCall("bash", { command: `git -C ${primary} branch -D feat/safe` }))?.block, true);
    // A merged branch deletes fine when asked for with `-d` or `--delete`.
    assert.equal(await guard.onToolCall("bash", { command: `git -C ${primary} branch -d feat/safe` }), undefined);
  } finally {
    cleanup();
  }
});

/**
 * The shape issue #935 actually hit: several commits, folded into the base by one squash commit
 * naming the pull request (`Title (#884)`, what GitHub writes), so every one of the branch's own
 * commits is ahead of the base AND `git cherry` reports `+` for all of them. `git merge --squash`
 * of a single commit happens to produce a patch-id the older proofs recognise; a multi-commit
 * branch does not, which is why the gap went unnoticed.
 */
async function repoWithSquashedSessionBranch(subject = "Some feature (#884)"): Promise<{
  primary: string;
  linked: string;
  cleanup: () => void;
}> {
  const repo = await scratchRepoWithWorktree();
  for (const [name, body] of [
    ["feat.md", "first\n"],
    ["notes.md", "second\n"],
  ] as const) {
    writeFileSync(join(repo.linked, name), body);
    await exec("git", ["-C", repo.linked, "add", "-A"]);
    await exec("git", ["-C", repo.linked, "commit", "-qm", name]);
  }
  await exec("git", ["-C", repo.primary, "merge", "--squash", "feat/x"]);
  await exec("git", ["-C", repo.primary, "commit", "-qm", subject]);
  return repo;
}

test("#935 guard: a multi-commit squash merge is provable by content, not only by patch ids", async () => {
  const { primary, linked, cleanup } = await repoWithSquashedSessionBranch();
  try {
    // The old proofs, on the real repository: ancestry says two commits are ahead, and patch ids
    // say every one of them is new. Without a content proof this delete has no route at all.
    const ahead = await exec("git", ["-C", primary, "rev-list", "--count", "feat/x", "^HEAD"]);
    assert.equal(ahead.stdout.trim(), "2");
    const cherry = await exec("git", ["-C", primary, "cherry", "HEAD", "feat/x"]);
    assert.match(cherry.stdout, /^\+/mu, "a squash merge leaves every branch commit looking new");

    await exec("git", ["-C", primary, "worktree", "remove", "--force", linked]);
    const stranded = new PrimaryWorktreeGuard(linked);
    assert.equal(
      await stranded.onToolCall("bash", { command: `git -C ${primary} branch -D feat/x` }),
      undefined,
      "the branch's content is identical to main for every path it touched",
    );
  } finally {
    cleanup();
  }
});

test("#935 guard: a squash merge later PRs moved on from is proved by the commit it landed in", async () => {
  const { primary, linked, cleanup } = await repoWithSquashedSessionBranch();
  try {
    // Another change to the same file after the squash: comparing the branch against the TIP of
    // the base now says "different", which is true of the base and nothing to do with whether the
    // branch landed.
    writeFileSync(join(primary, "feat.md"), "first\nlater work\n");
    await exec("git", ["-C", primary, "add", "-A"]);
    await exec("git", ["-C", primary, "commit", "-qm", "later work"]);
    await exec("git", ["-C", primary, "worktree", "remove", "--force", linked]);

    const tipDiff = await exec("git", ["-C", primary, "diff", "--name-only", "feat/x", "HEAD", "--", "feat.md"]);
    assert.equal(tipDiff.stdout.trim(), "feat.md", "the tip comparison alone would refuse this");

    const stranded = new PrimaryWorktreeGuard(linked);
    assert.equal(
      await stranded.onToolCall("bash", { command: `git -C ${primary} branch -D feat/x` }),
      undefined,
      "the squash commit still carries exactly what the branch had",
    );
  } finally {
    cleanup();
  }
});

test("#935 guard: a squash commit naming no pull request is a manual squash, and stays blocked", async () => {
  // Content equality alone would wave this through. It cannot carry the guarantee on its own: a
  // commit that changes nothing is invisible to it, so "nothing is left behind" has to rest on the
  // landing commit naming the request it folded.
  const { primary, linked, cleanup } = await repoWithSquashedSessionBranch("folded in by hand");
  try {
    await exec("git", ["-C", primary, "worktree", "remove", "--force", linked]);
    const guard = new PrimaryWorktreeGuard(linked);
    const blocked = await guard.onToolCall("bash", { command: `git -C ${primary} branch -D feat/x` });
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /pull request/u);
  } finally {
    cleanup();
  }
});

/**
 * The two ways the old equality read lost a path (#742 review): git's default quotePath
 * renders a non-ASCII path as a C-quoted string that matches nothing when fed back as a
 * pathspec, and git parses some filenames as pathspec magic and refuses the whole
 * command. In both shapes the failed or skipped read came back empty, and empty meant
 * "content equal" — so the branch looked landed and the delete was allowed. The proof now
 * reads paths NUL-separated and compares whole-tree diffs by set intersection, so neither
 * shape can produce a false equality.
 */
async function repoWithUnlandedPath(name: string): Promise<{ primary: string; linked: string; cleanup: () => void }> {
  const repo = await repoWithSquashedSessionBranch();
  writeFileSync(join(repo.linked, name), "never merged\n");
  await exec("git", ["-C", repo.linked, "add", "-A"]);
  await exec("git", ["-C", repo.linked, "commit", "-qm", "after the squash"]);
  return repo;
}

test("#935 guard: a non-ASCII branch path is compared, never C-quoted away", async () => {
  const { primary, linked, cleanup } = await repoWithUnlandedPath("café.md");
  try {
    await exec("git", ["-C", primary, "worktree", "remove", "--force", linked]);
    const guard = new PrimaryWorktreeGuard(linked);
    const blocked = await guard.onToolCall("bash", { command: `git -C ${primary} branch -D feat/x` });
    assert.equal(blocked?.block, true, "the file is only on the branch; equality must see it");
  } finally {
    cleanup();
  }
});

test("#935 guard: a branch path that is pathspec magic never turns a refused diff into proof", async () => {
  const { primary, linked, cleanup } = await repoWithUnlandedPath(":(bogus).md");
  try {
    await exec("git", ["-C", primary, "worktree", "remove", "--force", linked]);
    const guard = new PrimaryWorktreeGuard(linked);
    const blocked = await guard.onToolCall("bash", { command: `git -C ${primary} branch -D feat/x` });
    assert.equal(blocked?.block, true, "git refuses the magic pathspec; the proof must not read that as equality");
  } finally {
    cleanup();
  }
});

test("#935 guard: work the base does not have is refused, and the reason says what was tried", async () => {
  const { primary, linked, cleanup } = await repoWithSquashedSessionBranch();
  try {
    // Committed after the squash: this content really is absent from main.
    writeFileSync(join(linked, "unlanded.md"), "never merged\n");
    await exec("git", ["-C", linked, "add", "-A"]);
    await exec("git", ["-C", linked, "commit", "-qm", "after the squash"]);
    await exec("git", ["-C", primary, "worktree", "remove", "--force", linked]);

    const guard = new PrimaryWorktreeGuard(linked);
    const blocked = await guard.onToolCall("bash", { command: `git -C ${primary} branch -D feat/x` });
    assert.equal(blocked?.block, true);
    const reason = blocked?.reason ?? "";
    assert.match(reason, /provably loses nothing/u);
    assert.match(reason, /patch-equivalent/u);
    // Not "it might be unmerged": the guard now knows which proofs it ran and what each said.
    assert.match(reason, /git cherry/u);
    assert.match(reason, /squash/u);
    // And it names the route that works in-session instead of implying the operator must delete by hand.
    assert.match(reason, /branch -D feat\/x/u);
    assert.match(reason, /PI_ENG_PRIMARY/u);
  } finally {
    cleanup();
  }
});

/**
 * `main` gains `before` commits between the branch point and the squash, so the landing commit is
 * the NEWEST thing in the range a delete has to search. A candidate window that keeps the wrong end
 * of that range finds nothing on exactly this shape: a branch that lived while the base moved, the
 * repository #935 was reported from.
 */
async function repoWithSquashAfterBaseMoves(
  before: number,
): Promise<{ primary: string; linked: string; cleanup: () => void }> {
  const repo = await scratchRepoWithWorktree();
  for (const [name, body] of [
    ["feat.md", "first\n"],
    ["notes.md", "second\n"],
  ] as const) {
    writeFileSync(join(repo.linked, name), body);
    await exec("git", ["-C", repo.linked, "add", "-A"]);
    await exec("git", ["-C", repo.linked, "commit", "-qm", name]);
  }
  for (let i = 0; i < before; i += 1) {
    writeFileSync(join(repo.primary, `unrelated-${i}.md`), `${i}\n`);
    await exec("git", ["-C", repo.primary, "add", "-A"]);
    await exec("git", ["-C", repo.primary, "commit", "-qm", `base work ${i}`]);
  }
  await exec("git", ["-C", repo.primary, "merge", "--squash", "feat/x"]);
  await exec("git", ["-C", repo.primary, "commit", "-qm", "Some feature (#884)"]);
  return repo;
}

test("#935 guard: a landing commit is still found when the base moved far more than the candidate window", async () => {
  const { primary, linked, cleanup } = await repoWithSquashAfterBaseMoves(90);
  try {
    await exec("git", ["-C", primary, "worktree", "remove", "--force", linked]);
    const stranded = new PrimaryWorktreeGuard(linked);
    assert.equal(
      await stranded.onToolCall("bash", { command: `git -C ${primary} branch -D feat/x` }),
      undefined,
      "the squash commit is the newest thing the base gained, and the window has to reach it",
    );
  } finally {
    cleanup();
  }
});

test("#935 guard: removing a worktree that CONTAINS this session's directory is refused as well", async () => {
  const { primary, linked, cleanup } = await scratchRepoWithWorktree();
  try {
    // A session rarely runs in the worktree root; it runs in a directory of it, and removing the
    // worktree takes that directory with it.
    const deep = join(linked, "build", "tmp");
    mkdirSync(deep, { recursive: true });
    const guard = new PrimaryWorktreeGuard(deep);
    for (const command of [`git -C ${primary} worktree remove ${linked}`, `cd ${linked} && git worktree remove .`]) {
      const blocked = await guard.onToolCall("bash", { command });
      assert.equal(blocked?.block, true, command);
      assert.match(blocked?.reason ?? "", /worktree it is running in/u, command);
    }
    // A removal that does not contain the session directory strands nothing, so it is not this
    // rule's business.
    const inside = join(linked, "scratch");
    mkdirSync(inside, { recursive: true });
    await exec("git", ["-C", primary, "worktree", "add", "-q", inside, "-b", "feat/inside"]);
    assert.equal(
      await guard.onToolCall("bash", { command: `git -C ${primary} worktree remove --force ${inside}` }),
      undefined,
      "the session directory itself survives this removal",
    );
  } finally {
    cleanup();
  }
});

test("#935 guard: removing the worktree this session runs in is refused, and says what to do instead", async () => {
  const { primary, linked, cleanup } = await scratchRepoWithWorktree();
  try {
    const guard = new PrimaryWorktreeGuard(linked);
    for (const command of [
      `git -C ${primary} worktree remove ${linked}`,
      `git -C ${primary} worktree remove --force ${linked}`,
      `cd ${linked} && git worktree remove .`,
    ]) {
      const blocked = await guard.onToolCall("bash", { command });
      assert.equal(blocked?.block, true, command);
      assert.match(blocked?.reason ?? "", /worktree it is running in/u, command);
      // The point of the message: a session whose directory disappears cannot
      // even cd out of it — the exact dead end observed on 2026-08-09.
      assert.match(blocked?.reason ?? "", /cannot run/u, command);
      assert.match(blocked?.reason ?? "", /from a directory that is not inside it/u, command);
    }

    // Removing some OTHER worktree stays allowed: the guard protects this session,
    // not worktree management in general.
    const other = join(primary, "../scratch-other");
    await exec("git", ["-C", primary, "worktree", "add", "-q", other, "-b", "feat/other"]);
    assert.equal(await guard.onToolCall("bash", { command: `git -C ${primary} worktree remove ${other}` }), undefined);
    // And the same removal is fine from a session that is not living in it.
    const elsewhere = new PrimaryWorktreeGuard(primary);
    assert.equal(
      await elsewhere.onToolCall("bash", { command: `git -C ${primary} worktree remove ${linked}` }),
      undefined,
    );
  } finally {
    cleanup();
  }
});

test("guard: --git-dir does not route around the guard", async () => {
  const { primary, linked, cleanup } = await repoWithSessionBranch();
  try {
    await exec("git", ["-C", linked, "commit", "-qm", "more work", "--allow-empty"]);
    const guard = new PrimaryWorktreeGuard(linked);
    // This is the form a session reached for after `-C` refused it, and it got
    // through. Same checkout, same refusal.
    for (const command of [
      `git --git-dir=${primary}/.git branch -D feat/x`,
      `git --git-dir ${primary}/.git commit -m x`,
      `git --work-tree=${primary} --git-dir=${primary}/.git reset --hard HEAD~1`,
    ]) {
      assert.equal((await guard.onToolCall("bash", { command }))?.block, true, command);
    }
    // Against its own worktree the same forms are still allowed.
    assert.equal(await guard.onToolCall("bash", { command: `git --git-dir=${linked}/.git status` }), undefined);
  } finally {
    cleanup();
  }
});

test("guard: a session whose own worktree was removed is told so", async () => {
  const { primary, linked, cleanup } = await repoWithSessionBranch();
  try {
    await exec("git", ["-C", primary, "worktree", "remove", "--force", linked]);
    const stranded = new PrimaryWorktreeGuard(linked);
    const blocked = await stranded.onToolCall("bash", { command: `git -C ${primary} commit -m x` });
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /not inside a git worktree/u);
    assert.match(blocked?.reason ?? "", /git worktree remove/u);
    assert.match(blocked?.reason ?? "", /gives you one back/u);
  } finally {
    cleanup();
  }
});

// ── #730: data is data — heredoc bodies, quoted words, comments ──────────────

/** Verbatim shape from the issue: one prose line reads "...not from a git clone:". */
const HEREDOC_PROSE =
  "cat > /tmp/x.md <<'EOF'\n" +
  "The pin lives in the installed package, and the installed package is built\n" +
  "from the fleet checkout, not from a git clone:\n" +
  "EOF";

test("#730: prose inside a heredoc body is not a git invocation", () => {
  assert.equal(mutatingGitSegment(HEREDOC_PROSE), null);
  assert.equal(isMutatingGitCommand(HEREDOC_PROSE), false);
});

test("#730: a git command written as heredoc TEXT is data, not a verb", () => {
  // The body documents a command; it never runs. `cat` writes /tmp/notes.md and
  // nothing touches a repository.
  assert.equal(mutatingGitSegment("cat > /tmp/notes.md <<'EOF'\ngit clone https://example.invalid/r.git\nEOF"), null);
  // A tabbed body (`<<-`) is data too.
  assert.equal(mutatingGitSegment("cat > /tmp/notes.md <<-EOF\n\tgit push origin main\n\tEOF"), null);
});

test("#730: a quoted argument naming a mutating verb is data", () => {
  for (const command of [
    'echo "git push origin main"',
    'printf "%s" "git reset --hard"',
    'echo "git commit -m x" > /dev/null',
    "grep -rn 'git push' src/ | head",
  ]) {
    assert.equal(mutatingGitSegment(command), null, command);
  }
});

test("#730: a comment naming a mutating verb is data", () => {
  assert.equal(mutatingGitSegment("# git push --force origin main"), null);
  assert.equal(mutatingGitSegment("echo ok # then git push --force"), null);
});

test("#730: git in command position still blocks in every shape", () => {
  for (const command of [
    "git clone https://example.invalid/r.git /tmp/r",
    "cat > /tmp/x <<'EOF'\nhi\nEOF\ngit push origin main", // real verb AFTER the heredoc
    "$(git push origin main)", // command substitution is a command
    "'git' commit -m x", // quoting does not hide an invocation
    "echo ok; git push origin main",
  ]) {
    assert.equal(isMutatingGitCommand(command), true, command);
  }
});

test("#730: the guard lets the documentation command through and refuses the real one", async () => {
  const { primary, linked, cleanup } = await repoWithSessionBranch();
  try {
    const guard = new PrimaryWorktreeGuard(linked);
    assert.equal(await guard.onToolCall("bash", { command: HEREDOC_PROSE }), undefined);
    // The same session's real mutation of the primary checkout is still refused.
    const blocked = await guard.onToolCall("bash", { command: `git -C ${primary} commit -m x` });
    assert.equal(blocked?.block, true);
    assert.match(blocked?.reason ?? "", /PRIMARY checkout/u);
  } finally {
    cleanup();
  }
});
