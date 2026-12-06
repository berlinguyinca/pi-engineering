# Pi Engineering Runtime — Agent Policy

## Operating Mode

This repository is autonomous by default.

Recommendation equals action.

When there is a clearly preferable engineering choice, make it and continue. Do not ask the operator to confirm recommendations, implementation details, refactors, filenames, type names, dependency choices, test additions, documentation updates, or other normal software-engineering decisions.

The authoritative product and architecture specification is:

`docs/specs/pi-engineering-runtime-ledger-tournament-spec-v2.md`

Read the relevant portions before making architectural decisions.

## Questions and Escalation

Do not ask the operator a question unless all of the following are true:

1. The decision materially changes product behavior, public API, persisted data, security posture, or project scope.
2. Neither the specification, existing repository conventions, tests, nor upstream documentation resolve it.
3. There is no clearly preferable reversible choice.

If uncertainty can be resolved by inspecting code, tests, documentation, upstream projects, package APIs, or running an experiment, do that instead of asking.

If one task is blocked, document the blocker and continue all unblocked work.

Do not stop merely to report progress.

## Engineering Behavior

Prefer working software and evidence over discussion.

For every substantial change:

1. inspect the relevant code and architecture;
2. determine affected behavior;
3. implement the smallest coherent solution;
4. add or update tests;
5. run formatting;
6. run type checking;
7. run targeted tests;
8. run broader tests when warranted;
9. review the resulting diff independently;
10. fix material findings;
11. rerun verification.

Do not claim success based on model judgment alone.

Tests, compiler results, linters, static analysis, and reproducible runtime behavior are evidence.

## Scope

Pi Engineering Runtime must remain usable independently.

Core code MUST NOT require:

* AutoSpec;
* InferWeave;
* a distributed cluster;
* multiple models;
* GitHub.

AutoSpec and InferWeave are optional adapters.

## Context Discipline

Keep model context small.

Prefer:

* symbol-level retrieval;
* bounded structured worker output;
* fresh-context workers;
* persistent external state;
* artifact references;
* lazy retrieval of large output.

Do not pass full transcripts between workers.

Do not insert large compiler logs, test logs, repository dumps, or generated artifacts into model context when a compact summary plus artifact reference is sufficient.

## Implementation Discipline

Do not prematurely implement the entire long-term architecture.

Build vertical slices that prove interfaces.

Prefer abstractions that permit later expansion over speculative implementations.

Do not build a custom LSP implementation before evaluating available integrations.

Keep dependencies minimal and justified.

Use small coherent commits with conventional commit messages.

## Merge and PR workflow

Always integrate work into `main`/`master` through a pull request. Do not push
commits directly to `main`/`master`, and do not create merge commits on
`main`.

For every unit of work:

1. do the work on a dedicated feature/fix branch off an up-to-date `main`;
2. push the branch to `origin`;
3. open a PR against `main` (or `master`) describing the change and its
   verification evidence;
4. only merge the PR once it is green.

If a direct merge into `main` has already happened, prefer a clean branch +
PR for the next change rather than force-rewriting shared history.

## One agent, one worktree

This repository is worked on by several agents at once. Each one MUST work in
its own git worktree, and MUST NOT run `git checkout`, `git switch` or
`git reset` in a directory it does not own.

This is not a new rule. INV-004 already requires that "every implementation
candidate MUST execute in an isolated git worktree, branch, container overlay,
or equivalent sandbox", and the runtime enforces it for the candidates it
creates (`GitRepo.createWorktree`; `docs/architecture.md`, "Candidate
isolation"). Agents editing the repository directly were the exception, and the
exception is what broke. Since the 2026-10-20 augur incident the exception is
also ENFORCED for agents: the primary worktree guard
(`src/guard/primaryWorktreeGuard.ts`, docs/usage.md "Primary worktree guard")
blocks a session's own mutating tool calls against a repository's primary
checkout — `write`/`edit` into it, state-changing `git` commands in it, bash
writes into it — and points the model at its own worktree. Read-only inspection
and `git worktree` management stay allowed; production-ops sessions set
`PI_ENG_PRIMARY=1` before starting.

Three teardown rules follow from that, learned the expensive way. Retiring a
merged branch (`git -C <primary> branch -D <name>`) is allowed from a session in
its own worktree when the delete provably loses nothing — ancestry, patch ids,
or a landing commit that names the pull request it folded (a squash merge has no
ancestry or patch-id evidence to give, and `git cherry` reporting `+` is what
that merge looks like). And never `git worktree remove` the directory your own
session is running in: the harness refuses every later command with `Working
directory does not exist`, and the session cannot even `cd` out — remove it from
somewhere else, once the session is elsewhere or finished.

A hand `git worktree remove` of a finished worktree also deletes that worktree's
`.pi-eng/` state: the ledger event stream and the artifact store live inside the
checkout they serve, and the artifact store's lock-domain identity (the lock
directory's inode plus its domain token) is pinned to that directory, so a
substitute at the same path fails the integrity check and cannot be bootstrapped
over it. Before removing a worktree by hand, check whether its
`.pi-eng/ledger.jsonl` holds events the surviving ledger does not, and migrate
them or keep the worktree. The janitor's trash path does not have this problem:
moving the checkout keeps the inode.

    git worktree add ../pi-engineering-runtime-<topic> -b <branch> origin/main

Symlink `node_modules` into the new worktree rather than reinstalling. The
object store is shared, so every commit is visible from every worktree
immediately.

Rust builds the runtime spawns itself (verification stages, CAV runs, lifecycle
commands) get a per-worktree `CARGO_TARGET_DIR` under `~/.rust/cache` (mode
0700) and `RUSTC_WRAPPER=sccache` when installed, only for repos with a
`Cargo.toml` at the root (`src/git/rustBuildCache.ts`, README "Rust build
cache"). A worker's own `bash` tool calls get neither: nothing is exported to
`process.env`, so they build inside the worktree. Never point several
worktrees at ONE target directory: cargo's path+mtime freshness lets a
worktree reuse another's build of the repository's own crates. Set
`PI_RUST_CACHE_DIR` or `CARGO_TARGET_DIR` in the environment to relocate, not a
`.cargo/config.toml` in a worktree.

Worktrees the runtime creates are reclaimed by housekeeping
(`src/git/worktreeJanitor.ts`, README "Housekeeping") once their mission is
durably `COMPLETE`/`CANCELED` (never `FAILED`; only on `pi-eng-candidate-*`/`pi-eng-orch-*` branches with a parsable mission/task owner, never by age alone, and
only when `PI_HOUSEKEEPING=1` or `/gc --apply` opts in; the default and plain `/gc` are previews, and only
worktrees carrying the `pi-eng-owner.json` ownership marker in their git dir); uncommitted
work is committed to the worktree's branch first, and anything that cannot be
preserved is kept and reported. A sweep never deletes: the checkout is moved to
`<state-dir>/trash/<ts>/`, and only `/gc --purge-trash --older-than <days> --apply`
(default 14, minimum 7) deletes trash. Idle Rust cache generations
(`.pi-eng-rust-cache.json` marker required) go to `<rust-cache>/.trash` the same way.
`/gc --adopt-preview` is a read-only listing of legacy unmarked worktrees and Rust caches; nothing is adopted. Hand-made worktrees like the one above live outside
the `pi-eng-*` namespace and are never touched, so remove them yourself when
the branch has merged.

### Why this matters more than it sounds

A shared checkout has ONE `HEAD`. When an agent switches branches it does so
for everyone in that directory, including an agent halfway through a task.
Observed in a single session:

- Commits landed on another agent's branch, because the checkout switched
  between `git add` and `git commit`. The PR was then rejected with "No commits
  between main and ..." while the work sat, invisible, on a branch nobody was
  looking at.
- Recovering it required a cherry-pick, which gave the commits new hashes,
  which orphaned the roadmap evidence bound to them, which failed CI. An hour
  of cascade from one branch switch.
- `npm test` reported failures belonging to another agent's in-flight work, so
  a green change looked red. Telling the two apart needed
  `npx tsx --test $(git ls-files 'test/**/*.test.ts')`, which is not something
  anyone should have to think of.

Nothing was lost — git does not lose committed objects — but every recovery
above was avoidable, and none of it would have happened in separate worktrees.

### If you are in a shared checkout anyway

- Check `git rev-parse --abbrev-ref HEAD` immediately before committing, not
  only before starting.
- Treat `git status` as a snapshot another process can invalidate.
- Recover orphaned commits from `git reflog`; they are not gone.
- Never `git reset --hard` a branch another agent may be on. Move your own
  commits to your own branch and leave theirs alone.

## Which repository a git command reads

Run git with `-C <worktree>`. Never point `--git-dir` or `--work-tree` at a
repository from another working directory: `status`, `ls-files` and friends then
read the wrong work tree and report phantom modifications. Observed once as
`git --git-dir=<primary>/.git status --porcelain` with cwd `/tmp`, which listed
the primary checkout's tracked files as deleted; the same repository addressed
with `-C <primary>` reports 0 changes. A phantom finding of that shape almost
went out as a fact.

`-C` by itself is not the guarantee it looks like, because the environment
outranks the working directory — `GIT_DIR` (and `GIT_WORK_TREE`,
`GIT_COMMON_DIR`) choose the repository first:

    $ git -C /tmp/probe/real rev-parse --absolute-git-dir
    /tmp/probe/real/.git
    $ GIT_DIR=/tmp/probe/other/.git git -C /tmp/probe/real rev-parse --absolute-git-dir
    /tmp/probe/other/.git

So when code spawns git, hand it a filtered environment —
`withoutInjectedConfig(process.env)` from `src/git/gitEnvironment.ts` — instead
of `process.env`. `safeGit` does this, the self-update path does it (#590), and
so does every remaining git spawn in `src/` (#595). There is deliberately no
`harnessGit(worktree, args)` wrapper: the repository is named at the call site
with `-C`, and the one thing the environment must not be allowed to do is rename
it. `safeGit` goes further and refuses `--git-dir`/`--work-tree` outright
(`src/git/safeGit.ts`), because a command that may redirect the repository
cannot be checked against the repository that was inspected.

## Completion

Continue working until the requested milestone satisfies its acceptance criteria.

A milestone is not complete merely because the initial implementation exists.

Before completion:

* tests pass;
* type checking passes;
* formatting passes;
* package loading is verified;
* material review findings are fixed;
* documentation matches the implementation.

Only stop early for a genuine blocker that cannot be safely resolved autonomously.
