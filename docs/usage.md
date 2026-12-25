# Usage

This is the full reference. New here? Start with the one-page [quick start](quickstart.md).

`pi-engineering-runtime` runs as a pi extension inside a normal pi install and
works in any git repository. It requires no GitHub, AutoSpec, InferWeave, or
distributed infrastructure. The interactive pi session is used as usual; the
engineering runtime is available **on demand**.

## Install

```bash
pi install /absolute/path/to/pi-engineering-runtime
```

### Loading one runtime per session

An installed release with a current version and its host share a single command owner.
If Pi discovers both the package entry and the host entry, the first starts the host
and the second skips registration. Run `/pie status` or `/engineering version` to
see the host directory, the source of `/update` and any duplicate registration.
Use `/pie update --check` to reach the host directly when an older package or
another extension also declares `/update`.

Pi checks tool names after registration. Older releases and independent source
checkouts can still collide and produce `Tool "ledger_read" conflicts with <the other path>`.
Load just one copy. To work on a checkout in isolation, run

```bash
pi --no-extensions --extension /absolute/path/to/checkout/extensions/index.ts
```

A generation handover is not a second copy. The previous generation's tools stay
in Pi's registry, the first registration wins, and the incoming generation
inherits the names rather than re-registering them. Health checks therefore read
Pi's registry, not the generation's own registrations: an inherited `ledger_read`
satisfies "tools registered" (the check says so in its detail), so a live update
is not rolled back for a name its predecessor legitimately holds. A required tool
nobody holds still fails the check and rolls the candidate back.

## Running the full workflow

```bash
/engineer implement an isEven(n) helper in src/utils.js
```

The pipeline runs **asynchronously** with progress notifications:

1. **Scout** (fresh context) inspects the repo and recommends the smallest
   coherent change and the files to touch.
2. **Implement** a fresh worker edits an **isolated git worktree** (the main
   branch is never touched by the worker).
3. **Verify** runs deterministic gates (`node --test` etc.) and records evidence.
4. **Review** a fresh, independent reviewer inspects the candidate diff.
5. **Promote** — if clean, the verified change is merged into your working tree
   and the ledger records it. Material findings spawn a fix round (a child
   candidate) instead.

## Orchestration missions (explicit; no longer automatic)

A Mission starts when you ask for one: `/mission <request>`, or the model calling
the `mission` tool because you asked for a durable, verified run. Ordinary
coding prompts no longer start a Mission by default; they run in the normal
interactive session, and `/work` shows the tasks, runs and verification.
See [`docs/orchestration.md`](orchestration.md) for the full design.

The earlier behaviour (an engineering-intent prompt is told to run through the
`mission` tool) is still available with `execution.legacy_auto_invoke: true` in
`engineering.yaml`. **That setting is deprecated** and planned for removal once
the criteria in
`docs/specs/pi-engineering-missionless-fabric-20261028-v1/PHASE-6-RETIREMENT.md`
hold; nothing has been removed yet, and `/mission` and the `mission` tool stay.

```bash
/mission Add a health endpoint
/mission Find out why login fails
/mission-status
```

The pipeline routes intent, creates a durable **mission**, plans/executes
workers, runs validation, launches a fresh independent reviewer, and enforces
the deterministic completion gate — no `/engineer` or `/review` needed.

### worker_result guard, nudge and wrap-up

- **No-change guard.** A mutating worker (implementer, debugger, test-generator,
  clean-room-challenger) in a mission worktree cannot report `completed` over an
  untouched worktree: `worker_result` returns an error ("no changes vs base:
  commit your work or report blocked/partial with a reason") and the session
  keeps going. Only tracked changes and commits past the worktree's actual fork
  base (the mission base, or a repair/recovery candidate tip) count; untracked
  files alone do not. `blocked`, `partial` and `failed` reports are accepted as
  given. A `partial` report (`details.done` lists finished deliverables) is a
  resumable checkpoint: the broker keeps its commits, checkpoints the done
  deliverables, settles the execution like a wall-clock timeout and recovery
  re-plans only the remaining deliverables, with no retry attempt spent.
  Read-only roles are unaffected.
- **In-session nudge.** If a session ends without calling `worker_result`, the
  worker (or reviewer, with `review_result`) gets exactly one more turn in the
  same session ("Call worker_result now ..."). It counts as the same attempt; if it is ignored the run settles as the
  usual no-result failure.
- **Wrap-up.** When a task has an opt-in wall-clock budget
  (`limits.max_task_wall_clock_ms` or a task's `execution_budget_ms`), the worker
  gets one wrap-up turn at 75% of it so a timeout leaves a resumable partial
  result, and every 20th `bash` / `claim_deliverable` result carries a
  "Time budget: ... elapsed, ... remaining." line (override the interval with
  `PI_ENGINEERING_BUDGET_NOTICE_EVERY`). Standalone runs without an owner signal
  that set `timeoutMs` explicitly get a silence wrap-up turn after 75% of it.
  With no budget and no explicit `timeoutMs` (the default) nothing is injected.

### When a worker reaches a configured wall-clock limit

A mutating worker runs in a fresh isolated worktree. A task has no wall-clock
limit by default (see [Mission time limits](mission-time-limits.md)). When an
operator configured one (`limits.max_task_wall_clock_ms`, or a task's explicit
`execution_budget_ms`, including the 30-minute budget persisted on tasks created
before limits became opt-in), the worker may reach it without committing. If
its activity shows build commands (cargo, npm, gradle, ...), the mission's
failure reason and a `major` `execution_budget` finding say how much of the run
went to building. Two examples:

- "probable cold build in an isolated worktree: the worker spent 20m 0s of the
  30m 0s run in 12 build command(s) (cargo x12), 1 still running at the
  deadline, and made no commit"
- "... builds took the smaller part of the budget, so most of it went to other
  work (model turns, other commands)"

The runtime records only which build tool a command used and how long it ran,
never the command itself. The "cold build" wording appears only when builds
took most of the run.

A fresh worktree has no `target/`. Do not point every worker at one shared
`CARGO_TARGET_DIR`, for example by exporting it in the shell that starts pi.
Cargo identifies a workspace crate by its path relative to the workspace root
and decides freshness by mtime. Two worktrees sharing a target directory
therefore share artifacts for the repository's own crates. A worktree whose
sources are older than another worktree's last build reuses that build, so one
worker's tests run against another worker's code. Node needs no setup: the
repository's `node_modules` is symlinked into each worktree.

### Workspace scope

A mission may write only to the repositories it was clearly asked to change.
State the scope with directive lines. They take priority over everything else
in the request:

```text
writable: /home/me/src/service, /home/me/src/client
read-only: /home/me/src/shared-lib
Port the retry logic from shared-lib into both apps.
```

Recognized keys (case-insensitive; also as list items, inside a fenced block,
or as `do not modify:` followed by a list): `writable:`, `write:`, `target:`,
`targets:` grant write; `read-only:`, `readonly:`, `read only:`,
`reference:`, `references:`, `do not modify:` grant read only. If any
`writable:`/`target:` line is present, no other path is writable. A path that
is named both writable and read-only is refused. So is a writable root that
contains a read-only path, because a writable root cannot have a read-only
hole inside it.

Without directives the request text is read conservatively:

- A path is writable only if a change verb (fix, add, implement, update,
  install, refactor, port, …) is aimed at it and no restriction applies to it.
  If exactly one path is named and nothing restricts it, it is the target
  even without a verb.
- **Strong** restriction words make every path in their sentence (and in a
  list whose intro or header uses them) read-only: do not, don't, never,
  must not, avoid, skip, ignore, exclude, except, leave … alone, untouched,
  unchanged, must stay/remain, keep … as is, hands off, off-limits,
  read-only, refrain, forbidden, not allowed, reference, for context.
  There are three narrow exceptions:
  - In `Fix /a, but don't touch /b`, /a stays writable. The restriction sits
    in its own clause (split on `,` `;` `but` `and` `except`) and that clause
    names its own path.
  - With exactly one path named, a restriction about something else leaves
    it writable. Examples: "do not change the public API", "don't touch the
    CI config". A pronoun or repository noun ("do not modify it", "the
    repository") does not get this exception.
  - Result clauses are outcomes, not exclusions: "so it no longer crashes",
    "so that it does not leak", "to not use".
- **Weak** words restrict a path only when they sit right before it (or a
  negation right after it): no, not, nothing, none, without, `n't`, and the
  reference words review, analyze, inspect, look at, compare, copy, mirror,
  follow, port. `from /path` marks a source, so in
  `Port the change from /r into /t`, /r is read-only and /t is writable.
- A path that is read-only anywhere in the request is read-only everywhere,
  and so is everything inside it. `Only change /a` makes every other named
  path read-only.
- The launch repository stays the default target when every named path is an
  input or scratch location outside any repository (`~/Downloads`, `/tmp/…`,
  a log file), or lies inside the launch repository. Naming another
  repository, excluding the launch directory, an unexpandable path
  (`$HOME/x`, `C:\x`, `~user/x`, an existing `../x` outside the launch
  directory), or a restriction on "anything here" or "this repo" rules the
  default out.
- When a verb is aimed straight at a missing path, the request is refused.
  This covers a typo, an uncloned repository, a near-miss of an existing
  directory, or `~/x`. A protected path such as `/etc`, `~/.ssh` or `~/.pi`
  is refused the same way.

When the request does not grant write clearly, the mission is refused with a
message that names the directive syntax. Adding one `writable:` line is the
fix.

### Switching the model a mission uses

An explicit switch with `/model` (or model cycling) becomes the **operator
pin**. Every mission started from (or resumed in) this Pi process adopts it at
its next inference boundary:

- the next worker dispatch, including scout workers;
- for planner/worker (`PW-`) missions, the next contract dispatch, replan or
  review;
- a worker that is waiting for gateway capacity.

A stream already in progress is never interrupted. The pin wins over
`engineering.yaml` role pins and the capability router for every worker role,
with these exceptions:

- If the router or the gateway catalogue knows the pinned model cannot serve a
  role, that role is routed as usual and the mission says why. Reasons include a
  missing capability such as vision, a context window that is too small, no tool
  calling, or an unhealthy model.
- An independent reviewer never runs on the model that produced the work.
- In planner/worker missions the planner and the implementer stay on different
  models when another capable model exists. If the pinned model is the only one,
  both use it and the `MODEL_TRANSITION` says why.
- A reviewer may run on the pinned model when that model did not produce the
  work. The pinned model is usually also your interactive model.

A pin is a choice about inference, not about permission: if you pin a model the
operator marked review-only (`models.review_only`), the
[review-only model guard](#review-only-model-guard) blocks that session's own
writes, commits and merges.

**Scope.** The pin belongs to the Pi process, not to one conversation. The
runtime session id is a single id per process, so every mission that process
starts or resumes counts as "this session's". `/new` clears the pin for all of
them. Missions started by other Pi processes are not affected.

**Persistence.** Each mission that adopts the pin stores it, so the pin survives
a restart. A stored pin keeps overriding role pins after the restart. It also
keeps the mission waiting on that model when the model is out of capacity: a
pinned model is never given up for an alternate. Each adoption is logged as a
`MODEL_TRANSITION`. `/engineering-status` and mission status show
`model: X (operator pin)`.

**Releasing it.**

- `/engineering-model auto` clears the process pin and releases the pins stored
  on this process's live missions.
- Switching back to the model the session started on clears the process pin.
- `/mission resume <id> --model auto` releases one mission, for example a
  mission from before a restart. The mission tool's `clear_pin` action does the
  same.

A released mission uses role pins and the router until you switch models again.

Automatic fallback of the interactive model (`PI_GATEWAY_MODEL_FALLBACK_ENABLED`)
is still off by default, and a switch it makes is not an operator pin.

Following the gateway's own advice is on by default: when a request is refused
with `IW-ACT-RETRY-ALTERNATE` ("try another eligible deployment", scope
`model`), the runtime switches the session to a stand-in that fits its context
and modality and continues the turn on it, with a notice naming both models.
The envelope names no model, so the choice is the runtime's (the same chooser
as the fallback above; it refuses any model the session would not fit in). If
no stand-in fits, the request waits as before and ends with the advice (a
stand-in that stopped fitting mid-turn is handled by taking the declared delay
and retrying the same model, at most three times). A model left this way is not
chosen again for ten minutes, so two models short of capacity cannot trade the
session back and forth. Set
`PI_GATEWAY_ADVISED_MODEL_SWITCH=false` to only print the advice. A switch made
this way is not an operator pin either; `/model` changes back.

### Provider failures before any tool call

An implementer execution that fails on the provider (connection error, timeout,
5xx, a gateway capacity hold or alternate-route retry) before any tool call ran
has no side effects, so it does not consume a task attempt. The mission parks in
`WAITING_FOR_LLM`; its `nextAction` reads for example "waiting for provider: 3/20
zero-tool-call retries (connection error); next probe at ...", and the task
re-runs when the recovery probe allows. Unless you pinned a model, the next run
may use another eligible model. A pinned model is waited on rather than
switched (see "Switching the model a mission uses" above).

`PI_GATEWAY_MAX_ZERO_TOOL_RETRIES` (`max_zero_tool_retries`, default 20) is how
many such relaunches a task gets at normal pacing. Past it the mission keeps
waiting in `WAITING_FOR_LLM` and relaunches only on an authoritative healthy
probe; it is never `BLOCKED` for this. Executions that ran tools count as
attempts as before.

### Gateway recovery capacity checks

For InferWeave, the recovery probe authenticates to the model catalogue and
reads `/iw/v1/admission` for the selected model. Catalogue `slots` is a capacity
ceiling. Automatic recovery requires measured immediate model headroom and an
empty model queue; spare queue room alone does not release a paused mission.
The probe supports both the Go model-keyed report and the Rust model-array
report. Go capacity must be known and less than 90 seconds old. Logical aliases
are matched using the catalogue or admission report's explicit model mapping.

This is a model-level readiness check. Caller, session, priority and downstream
limits can still refuse a request; another caller's aggregate queue or priority
statistics do not establish availability for this mission. When Go diagnostics
report an effective model or global active limit, the probe also checks it.

Missing, stale or unsupported admission telemetry is **unknown capacity**, not
proof of either free capacity or a model outage. An idle Go model may have no
tracked admission row. Such answers do not establish automatic recovery and can
leave a mission waiting until telemetry appears. Plain OpenAI-compatible
providers retain their model-availability check without requiring InferWeave.

For a legacy gateway without suitable admission telemetry, an operator can set
`PI_GATEWAY_HEALTH_URL` to an explicitly chosen gateway base URL to use the
existing HTTP readiness probe instead. This override proves only that the
selected health endpoint responds; it does **not** measure queue headroom.
Ordinary `/mission resume` is not a guaranteed bypass of the capacity probe.

### Reviewer tools and the candidate guard

The reviewer gets `read`, `bash`, `repo_search` and `symbol` next to the evidence
tools, and its prompt carries the diff, the validation result and the criteria IDs
as untrusted data. Because `bash` is not sandboxed, every review attempt is guarded:
the candidate worktree must still be at the recorded candidate commit with a clean
tree, no new ignored files, unchanged `git for-each-ref`, and unchanged shared
`hooks/` and `config`. On a violation the worktree is reset to the candidate
(`git reset --hard`, `git clean -fd`, new ignored paths removed), the attempt fails as
invalid output, and the review re-runs; changed refs or hooks are reported but not
restored. Residual risk, accepted for now: writes outside the worktree and network
access are not detected, since there is no read-only bash wrapper.

### Reviewer retries on a dead provider

Gate roles (reviewers and challengers) judge work and have no side effects, so
they do not wait out a dead route in-session. Next to the worker-wide
`PI_GUARD_TRANSIENT_*` variables, `PI_GUARD_GATE_TRANSIENT_MAX_ATTEMPTS`
(default 2) caps the transient retries a gate role spends on one model; after
that the review moves to the next eligible model, and a provider whose connection
was refused is skipped for five minutes. An operator-pinned reviewer is exempt
from the cap and keeps waiting, unless its host refuses connections or does not
resolve; then it moves to another model with a notice.

### Updating and hot reload (`/pie`)

`/pie` is the short alias for everything pi-engineering registers: `/pie
update`, `/pie reload`, `/pie version`, `/pie rollback`, `/pie status`, `/pie
cancel`, and any pi-engineering command by name (`/pie mission status` is
`/mission status`; `/pie` alone lists them).

When Pi loads pi-engineering from a git checkout, a commit landing on that
checkout hot-reloads every running session by itself within about 15 seconds:
the Host hands over to a new generation at the next safe point and the same
conversation continues. Nothing has to be restarted. Uncommitted edits are
never loaded: while a tracked file has uncommitted changes, a new commit is
not reloaded either (the handover would copy the half-edit); you are told
once, and the reload happens as soon as the tree is clean, or at once with
`/pie reload`. Summary and compaction calls, which have no turn to continue,
wait out a gateway hold instead of switching models. `/pie update` does the same immediately, and it always asks the update remote
first: if the checkout's HEAD is behind the channel tip, the tip is installed
instead of the checkout being reloaded (a checkout 463 commits behind main used
to hot-reload itself and report success). A checkout that carries the tip — a
merge you just made, or unpushed development work on top of it — is still
reloaded, because that is the update you meant. `--check` reports both, and
`--channel`/`--commit` always go to the remote. `PI_ENGINEERING_AUTO_RELOAD=0`
turns the automatic reload off.

A session on another host, loading pi-engineering from a clone that tracks
GitHub, follows it too: every 5 minutes the checkout is fetched and
fast-forwarded (only when clean and strictly behind its upstream; a diverged
or dirty checkout is never touched), and the new commit hot-reloads the
session the same way. `PI_ENGINEERING_FOLLOW_REMOTE=0` turns the fetch off.

### Session start time

An installed version (`/pie update`) is built into one file,
`.pi-engineering-runtime.v1.mjs` in its version directory, before it is
validated: the validation child reloads the candidate from that file, and a
build that fails there is dropped, leaving the sources. Sessions then load that one file
instead of about 500 sources. The build is made by the Host that runs the
update, so the first version it appears in is the one installed *after* the
Host itself has it. A version without the file, or whose file does not import,
loads from its sources; the second case prints `runtime bundle not used`.
`PI_ENGINEERING_BUNDLE=0` always loads the sources.

A checkout is loaded from its sources, so that what runs is what you edit. Pi
keeps its transpiled files under `$TMPDIR/jiti`; the first start after that
directory was emptied (a reboot, usually) takes several seconds longer.
`PI_ENGINEERING_BASELINE=0` skips the copy of the checkout made at start, which
is what a failed reload rolls back to; it saves well under 0.1 s.

### Interrupting and cancelling a mission

Pressing Esc while the `mission` tool or `/mission` runs **pauses** the mission
instead of cancelling it. In-flight work stops, interrupted tasks stay
resumable, and progress is kept. The mission waits until you continue it with
`/mission resume <id>` or the tool's `resume` action. A resumed mission keeps its
operator pin. Only an explicit cancel ends a healthy mission: `/mission cancel
<id>`, or the tool's `cancel` action.

The pause is recorded on the mission the moment Esc lands. Until you resume it,
nothing automatic resumes it: not the supervisor, not infrastructure
auto-resume, not repair. The pause shows wherever a mission's state shows:
mission status, `/mission-status`, the tool's status action, `/engineering-status`
and the footer. It reads `PAUSED by operator at <time> — automatic
repair is off; resume with /mission resume <id> (add --model auto to release a
model pin)`, next to the mission's operator pin if it has one. It survives a
restart and clears on `/mission resume` or `/mission cancel`.

A mission that cannot pause stays in the state it is in and is not cancelled;
the tool reports "interrupt noted". This covers a mission that is
`NEEDS_ATTENTION`, `BLOCKED` or `WAITING_FOR_USER`. An interrupt that arrives
before any work was planned still cancels, because there is nothing to keep.

#### Pausing a mission you name: `/mission pause <id>`

Esc pauses the turn you are watching. Dozens of missions can run at once, and the
one worth stopping is rarely the one on screen, so a mission can also be paused
by name: `/mission pause <id>`, or the `mission` tool's `pause` action. No live
turn is needed. The pause is written to the mission first, so automatic recovery
is off from that instant and the supervisor leaves the mission alone even after a
restart; then whatever is live is stopped — a dispatched pipeline parks itself
with its work, a queued or waiting mission is parked with its resume recorded.
`/mission resume <id>` continues it.

A mission that has not dispatched yet is paused rather than cancelled. The Esc
path cancels that state because an interrupt during planning preserves nothing;
reusing it for a named pause would destroy missions whose operators only asked to
stop them, and a cancel cannot be resumed.

### What you see while missions run

Two surfaces show mission activity, and they share one arbiter
(`src/status/surfaceBus.ts`) instead of guarding each other out:

- the native working line, which the foreground agent owns while it runs, and
  which the mission strip takes back the moment the turn ends;
- the `engineering-missions` strip, ranked by who needs you first, plus the
  terminal title and one notification per state change.

Each producer claims a surface with a priority, so a third claimant — a recovery
notice, a gateway wait — needs to know nothing about the others, and a claim that
expires cannot keep a surface after its reason has ended.

The strip shows the missions **this window runs**. Durable mission state is shared
by every pi window on the machine, so backfilling the strip from it is scoped to
the session that started each mission (`mission.parent_session_id`): a fresh window
opens with an empty strip instead of mirroring queues it is not driving, and
mission output stays in the window the mission runs at. Live activity still arrives,
because a runtime emits it only for missions it is running here. Set
`PI_MISSION_PRESENCE_SCOPE=all` for one machine-wide dashboard, or
`PI_MISSION_PRESENCE=0` to drop the strip entirely.

The strip and the working line lead with **evidence**, not with a mission's
narration about itself. Attention is derived from observability facts in a fixed
order — you being the next actor, exhausted recovery, failure, blocking review
findings, failing tests, a loop counter, your own pause, a parked state, a stall,
a wait past its deadline, progress age, and the one case where neither heartbeat
nor progress proves the work is alive — and the strongest fact is what you read.
"repeated tool call ×9" is something you can act on; "working on it" is not. The
derivation is pure and reads no model text, so two operators looking at the same
mission see the same reason.

The evidence reaches the row you scan, not just the notification. Markers mean:

| Marker | Meaning                                                            |
| ------ | ------------------------------------------------------------------ |
| `!`    | you are the next actor — nothing else ranks above it                |
| `*`    | worth a look: looping, blocked on a finding, failing tests, stalled |
| `#`    | parked — its work is kept and it waits for `/mission resume`        |
| `~`    | waiting (cooldown, gateway, lease)                                  |
| `>`    | running                                                            |
| `v` `x`| complete / failed or cancelled                                      |

A row with evidence appends the reason at the end (`· repeated tool call ×12 —
read src/status/presence.ts`); the full sentence stays on the working line and the
notification. The header counts the markers the rows show, by the same function, so
it cannot claim "0 needs you" above two `!` rows, and `running` counts only rows
that are actually running.

When a mission worker's model runs out of capacity (`queue_deadline_exceeded`,
`queue_timeout`, `CAPACITY_EXHAUSTED`), the worker first waits out the gateway's
advertised holds. If the hold is for one model (not the whole account) and the
router can place the role on a comparable model, the mission switches to it
automatically after a finite number of holds and carries on; the saturated model
stays eligible for other work. An account-wide hold (a shared queue, a
concurrency ceiling) is still waited out, and an operator-pinned model is never
given up for an alternate. While waiting, the mission shows `model X is out of
capacity; … switch with /model to continue`, so you can move it without
cancelling; a switch ends a capacity hold within about a quarter of a second,
without waiting out the gateway's advertised retry time.

### Same providers on every machine: `/model-sync`

`/model-refresh` is the only thing that edits a provider's model list, and it
reloads Pi after a real write (not on `--dry-run`). The old `/refresh-models`
name remains an alias. `/model-sync` keeps the
*provider definitions* identical across machines, then calls `/model-refresh`
and reloads once. Pi's own `/model` stays the way to pick a model.

Each machine pulls one canonical, key-free file, named in
`~/.pi/agent/model-sync.json`:

```json
{ "source": "ssh://bender/home/me/.pi/agent/canonical-providers.json" }
```

`source` is a file path, an `http(s)://` URL, or `ssh://host/absolute/path`
(plain `ssh`, batch mode, no shell). The canonical file is
`{"providers": {"<id>": {"baseUrl": "...", ...}}}` and is refused if any provider
carries `apiKey`, `headers`, a token or similar at any nesting level, including
model overrides, or credentials in a URL: credentials are per device, so
each machine keeps its own. A provider the machine has no credential for is
reported `needs-key` and not created. Only the keys the canonical file names are
replaced (unknown keys survive); its `models` only seed a provider that has none.

`/model-sync --dry-run` previews and writes nothing; `--no-refresh` aligns
settings without probing models; `--check` is a read-only drift report ("In
sync." or "Out of sync"). Add `"checkOnStart": true` to `model-sync.json` for a
quiet check at session start that speaks only on drift.

Every write of `models.json` appends a line to `models.json.writers.log` (time,
writer, pid, parent pid, provider ids and HTTP(S) origins; last 200 kept), so an
unexplained change can be traced to the process that made it. URL credentials,
paths, queries and fragments are omitted because they can contain keys. The log
is private (0600), and logging failures never fail a successful config write.

`/models` is the model picker with a tab per provider. Pi's built-in `/model`
offers only an all/scoped toggle that mixes every provider into one list, and an
extension cannot replace it, so `/models` is a sibling command. It opens on the
current model's provider; `Tab`/`Shift+Tab` (or `←`/`→`) move between the
provider tabs and an `all` tab, typing filters within the tab (several words must
all match), `↑`/`↓` move, `Enter` switches and `Esc` cancels. `/models qwen`
opens with the filter filled in. The `all` tab labels each model with its
provider; a provider tab does not need to.

`/model-refresh [provider] [--timeout seconds] [--dry-run] [--prune]` refreshes
all configured providers, or only the named provider. Up to four probes run at
once within each provider. Each probe waits up to **20 seconds** by default and
a timed-out probe is not retried: a model that is already configured stays
configured (a timeout never prunes it), but a model that is not yet configured is
not added until it answers, and the report names it with a hint. If every probe
times out or is refused for capacity, nothing is verified, the configuration is
kept, and the report says to raise the timeout. For first-time additions,
cold-loading models or a slower endpoint, use
`/model-refresh metabolomics --timeout 120`. Only a 400 rejection is retried,
once, with minimal parameters; that retry shares the remaining part of the
original deadline, so one model never holds a worker for more than the timeout.
The timeout accepts 1–3600 seconds
per probe. Discovery has a separate
15-second deadline.

**Gateway-only providers.** Every Pi instance points at one gateway, so
`/model-refresh` also keeps the provider list of `models.json` to hosts on an
allowlist (default: `llm.metabolomics.us`). A provider whose `baseUrl` host is
not allowed, or that has no valid `baseUrl`, is removed after the usual backup,
and the report names it (provider id and host only, never the URL or key).
`--dry-run` reports what would be removed. Only a full refresh removes providers:
`/model-refresh <provider>` touches just the one it names. `/model-sync` skips
canonical providers outside the allowlist, so it never re-adds what refresh removes. A host that legitimately needs
another endpoint sets `PI_ENG_ALLOWED_PROVIDER_HOSTS` to a comma-separated list
of hostnames; `*` disables the policy.

While refresh runs, the footer and a progress panel show the provider, a bar and
completed-model percentage, plus the current model, attempt, elapsed seconds
and deadline. For example: `metabolomics [##--------] 20% (1/5 probed)` and
`Probing flash-next · attempt 1/2 · 12s / 20s`. With several probes running, the
panel shows the oldest one and appends `(+3 more)`. The elapsed time updates every
second; the percentage advances only when a model's probes finish, so it can
remain at 20% while a slow model answers. The panel clears on completion,
failure or cancellation.

Gateway aliases are kept and probed under their advertised route ID; a working
backing model does not prove that its aliases work. The gateway names what answers
behind a route with `x_members` on the route row — the concrete ids that serve it,
and nothing else. The progress panel and final report show
`alias → member[, member…]`; a route with one member records it as the backing
model, a route with several (failover) records them all and names none as "the"
backing model, because choosing one would guess. New aliases inherit input,
reasoning, output limit, cost and compatibility
settings from their configured backing model when available, bounded by the
alias's advertised context window. Other additions report inferred settings.
Existing model names and settings survive refresh, and identical IDs in two
providers remain separate entries.

**The probe decides which routes exist; the listing alone never does.**
`GET /v1/models` is not authoritative on a real gateway. Recorded live on
2026-11-03 against `llm.metabolomics.us/v1`, it returned seven rows while eleven
routes answered `/v1/chat/completions` — and two of those seven advertised rows,
`laya` and `laya-text`, produced no completion at all (a plain request got 404
`Model laya is not served here`; an hour later the same route returned HTTP 200
with an empty message). A refresh that trusted the listing
therefore deleted working models (the operator report that opened this was "I
still don't see the `qwen3.8-27b` alias", and a refresh really had pruned it)
while adding routes that cannot serve a request. With probing on, which is what
`/model-refresh` does, refresh gathers route names from three sources:

- aliases the gateway advertises with `x_alias`;
- the family / size / modality combinations implied by the concrete rows it
  lists, in **both** modalities — `qwen3.8-27b-text` answers even though the
  only listed 27B build is a vision one;
- every configured route name the listing no longer covers.

Each candidate is configured **only if a completion answers for it**, and is
removed only if a completion refuses it *and* no listing claims it. A name
nothing advertises is written as
`qwen3.8-27b-text → … (gateway route; answers, not advertised)`, so the weaker
evidence is visible exactly where the model gets chosen. Where probing cannot
run — a library caller, or a provider API that cannot be probed — nothing is
added from a name alone and nothing is deleted for being unlisted; those entries
are reported as `kept without evidence`. An id that follows the concrete
`<family>-<size>-modality-…-quant-…` grammar names a build rather than a route:
alias mode replaces builds with their routes, so a build the listing no longer
shows is retired without needing a probe.

A written alias name says what answers behind it, so `/model` and the status line
never leave that ambiguous: `qwen3.8-text →
qwen3.8-flash_next-modality-text-quant-w3a8 (gateway alias)`, or
`qwen3.8 → 27b/flash/flash_next ×4 (gateway alias)` when several members
share the route and a failover between them changes the model — the size classes
are named, and the member ids are in the report rather than the picker label. Canonical ids carry
their size class (`<family>-<size>-modality-…`), so `qwen3.8-27b-…` is the 27B build
and `qwen3.8-flash_next-…` is Flash-Next; an id outside that grammar has no size
class and none is invented. Where an alias's own name says nothing about what it
runs, refresh reports it — `ambiguous: qwen3.8-text — it runs
qwen3.8-flash_next-modality-text-quant-w3a8 (flash_next), which the name does not
say` — because a session on that name is on Flash-Next while the name implies
nothing of the sort. Pin the concrete id, or a name carrying the class
(`qwen3.8-flash_next-text`), when cost or quality depends on which model answers.
Which class a route answers with is the gateway's decision and can change between
runs; the report reflects `x_members` at the moment it ran.

Because refresh configures aliases only, it also moves pins that still name a
concrete id — otherwise they would dangle the moment that id leaves the catalogue.
It rewrites `provider/id` references in `~/.pi/agent/settings.json`,
`~/.pi/agent/engineering.yaml` and the repository's `.pi/engineering.yaml`, plus a
`defaultModel` paired with `defaultProvider`. Edits are textual, so comments and
layout survive; each changed file is copied to `<file>.bak-<timestamp>-model-refresh`
first, file modes are kept, a `--dry-run` writes nothing, and a second pass changes
nothing. A glob such as `metabolomics/*` is not a pin and is never touched.

**A pin only moves onto an alias that answers as the model it named.** Membership
decides this when the gateway publishes `x_members`: the pinned model must be a
member, or every member must be of the pinned size class. Where membership is
unpublished, the alias name must carry the class. So a pin on
`metabolomics/qwen3.8-27b-modality-vision-quant-q8_k_xl` moves to
`qwen3.8-27b-vision`, never to `qwen3.8`, whose members also include Flash — the
move that would quietly change which model runs. When nothing covers the pin
faithfully it is left exactly as written and reported:

```
pin not moved: …/engineering.yaml names metabolomics/qwen3.8-27b-…, which no served
alias covers (metabolomics/qwen3.8 its members are flash, flash_next, not 27b)
```

That is deliberate: a pin that names no configured model fails visibly, while a
pin widened to a family alias runs a different model without saying so. Pick a
route whose members are the class you meant, or configure the concrete id with
`PI_MODEL_REFRESH_CONCRETE=1 /model-refresh`.

`/model-refresh` probes each model with one minimal request: 64 output tokens, no
streaming, no tools, no images. A model whose probe gets HTTP 400 is retried
once without the optional parameters (`temperature`, `reasoning_effort`). Each
model gets its own verdict:

- **working**: any answer with a completion, applied. A reasoning model that
  spends the whole budget thinking (empty text, `finish_reason: length`) is
  served. Models configured with `reasoning: true` get a 256-token budget.
- **excluded**: 404 or `model_not_found`, and the model is also gone from a
  fresh `/models` listing. Pruned. A 404 for a model that is still listed, or
  one the listing cannot confirm, is inconclusive.
- **rejected**: still 400, 413 or 422 after the retry.
- **inconclusive**: 429, 5xx or a timeout.

Rejected and inconclusive models keep their configured entry, are never added,
and are listed with the gateway's own error text. Only an authentication or
account-wide refusal stops a provider's refresh. In that case its configuration
is left as it was.

### Mission planning for non-trivial goals

A mission whose goal implies more than one deliverable, names several paths, or runs past 30 words makes ONE planner call (role `planner`, strongest routed model, the planner/worker `PLANNER_PROMPT`) and gets a bounded task DAG: per-task `write_domains`, `relevant_files` and `verification` (handed to each worker as its context). Tasks run in parallel only when their write domains are disjoint; overlapping ones are serialized. Trivial goals keep the single task. A malformed or empty plan falls back to the single task and records a minor `mission_planner` finding. `PI_MISSION_PLANNER=on|off|auto` (default `auto`) forces or disables it. Task domains are pre-validated: absolute, `..`, `.git`, forbidden, read-only and out-of-manifest domains are dropped, and a task left with none falls back to the single task (the finding names the rejected domains). The call is bounded by `PI_MISSION_PLANNER_TIMEOUT_MS` (default 600000); a transient failure is retried once, then falls back with a finding saying transient.

## Subagent delegation (`subagent` tool)

The runtime ships a `subagent` tool for delegating work to child `pi` processes with isolated context windows. It is vendored from the official `@earendil-works/pi-coding-agent` example (`examples/extensions/subagent/`, MIT) with governance patches — see `extensions/subagent/VENDORED.md` for the pinned version and patch list.

- **Modes:** single (`{agent, task}`), parallel (`{tasks: [...]}`, max 8 tasks, 4 concurrent), chain (`{chain: [...]}` where `{previous}` carries the prior step's output, capped at 50 KB per handoff).
- **Built-in agents:** `scout` (read-only investigation), `planner`, `reviewer`, `worker` — mapped 1:1 from the mission role prompts in `src/workers/prompts.ts`. Custom agents are markdown files with YAML frontmatter (`name`, `description`, optional `tools`, `model`) in `~/.pi/agent/agents/` (user scope, default) or `.pi/agents/` (project scope, opt-in via `agentScope: "both"` and a trust confirmation). User/project definitions override built-ins with the same name.
- **Governance:** every child runs with `--no-extensions` and `PI_MISSION_DEPTH=1` (no nested runtime or mission custody), holds a shared gateway admission slot for its lifetime, and re-emits its tool calls as `subagents:tool_call` events for the InspectorFeed. Aborting the tool call SIGTERMs the child (SIGKILL after 5 s); aborting while the child is still queued for admission returns at once and never leaks the slot. A model from a provider this runtime registers in code (e.g. `inferweave/…`, absent in a `--no-extensions` child) is dropped from the child's `--model` flag, so the child falls back to its own default model instead of failing.
- **Registration:** the tool goes through the same collision-tolerant core registration as everything else; if you have also installed the upstream example as a separate extension, this copy is skipped with a notice (or vice versa) instead of failing session load.

## Interactive skills and plugins

Keep each trusted skill in its own directory, for example `.claude/skills/review/SKILL.md`.
Use YAML frontmatter with `name: review` and a short `description`. Keep references and scripts beside the skill.
Pi lists the description and file location in the prompt. Selecting `/skill:review check this change`
expands the body into the session transcript with its name and location. Loading a skill does not execute its scripts.
Review instructions and bundled files before trusting a new source.

Pi discovers native skills under `.pi/skills` and the agent's `skills` directory.
Start `pi --engineering-claude-skills project` to include the current project's `.claude/skills`,
use `user` for `~/.claude/skills`, or `both` for project followed by user.
Pi keeps the first definition of each name. Existing native and already loaded plugin skills take precedence over these added paths.
Use `/engineering-skills` to list active commands and their winning paths, or `/engineering-skills review` to filter by name.
Use `/reload` after installing a skill. The CLI's `--no-skills` disables the additional directories.
Worker isolation and verified worker packs are unchanged.

## Lean tool set (`PI_ENGINEERING_TOOLS`)

Every active tool's declaration (name, description, schema) is resent on every request, so the model sees only the engineering tools that earn that cost. `PI_ENGINEERING_TOOLS=lean` (default) declares `ledger_claim` and `ledger_evidence` (the claim count rule demands an `EVID-` id, and `ledger_evidence` is the only tool that mints one). `ledger_read`, `artifact_read`, `repo_search`, `symbol`, `tests_for`, `subagent` and the `verify_*` tools stay registered with exposure `deferred`: not declared, but callable from `codemode` scripts (`searchTools()`, `describeTool()`, `tools.<name>()`) and findable by pi's `tool_search`. `PI_ENGINEERING_TOOLS=all` declares all of them; `/engineering-tools all|lean|status` switches the running session. Only this extension's tools are ever changed; pi's own and other extensions' tools are left as they are. Mission worker sessions always get the full set.

## Verify tools (`verify_web`, `verify_deploy`, `verify_stubs`, `verify_ci`)

Four tools that check finished work instead of taking the model's word for it (`src/delivery/`). They report and never change
or block anything. Like the other deferred tools (see "Lean tool set") they are callable from `codemode` and with
`tool_search`, and `/engineering-tools all` declares them. Esc stops each of them at once. A check that could not finish is
never a pass.

- `verify_web(url, routes?, reference?, max_pages?)`: opens every same-origin page it can reach, and every route you name, in
  headless Chromium. It reports HTTP errors, console errors, failed requests and near-empty pages, and saves desktop and phone
  screenshots under `~/.pi/pi-engineering/verify/<time>/`. Routes resolve under the start URL (`/app/` + `/about` is
  `/app/about`). With `reference`, pages that work there but not here are defects. A redirect is
  followed within the site (http/https, `www.`); one that leads to another site is a defect. It stops after 10 minutes and
  reports what it checked until then.
- `verify_deploy(url, routes?, expect_commit?, mcp_url?, health_path?, internal?)`: checks DNS, the TLS certificate (more than
  7 days left), the HTTP to HTTPS redirect (not for a URL with its own port), the health path (default `/healthz`), each route, the live commit (in the health
  response, `/version` or `/v1/capabilities`), that the service does not call itself a stub, and MCP `initialize`.
  `internal: true` skips the TLS and redirect checks for a plain-http service on a private network.
- `verify_stubs(path, host?)`: finds shipped code that describes itself as a stand-in ("stub module", "mock response for now"),
  locally or over `ssh` where the service runs. Tests, fixtures and files named as test doubles are left out. A file that only
  describes stand-ins can carry the comment `pi-delivery: allow-stub-text`. A directory without source files is an error, not a
  clean result.
- `verify_ci(pr?, timeout_minutes?)`: waits for the pull request's checks through `gh pr checks` (default 30 minutes) and lists
  them. It passes only when no new check has appeared for a minute, because CI registers its checks one by one. Without a pull request, or in a repository without CI, or when every check was skipped, the answer is NOT APPLICABLE; a timeout is UNKNOWN.

## Delivery hints

Some calls usually end in a delivery that only looks finished. The call runs as asked, and a short "why, and what to do instead"
is appended to its result, once per file and session (`src/delivery/hints.ts`). Nothing is blocked.

| Hint on | Not on |
|---|---|
| Shipped code that calls itself a stand-in ("stub module", "mock response for now") | Tests, fixtures and files named as test doubles |
| Editing code, or `git stash`/`apply`, over `ssh` under `/opt`, `/srv`, `/var/www` or `/usr/local` | A checkout in a home directory; `git reset --hard origin/main` |
| Filtering a package out of `requirements*.txt`, `pyproject.toml` or `package.json` | Filtering comments or blank lines |
| `git config user.email` or `user.name` with a value | `git -c user.email=... commit`; a new or temporary repository |
| Report files such as `DEPLOYMENT_COMPLETE.md` | Files under `docs/`, `notes/`, `reports/`, `analysis/` or `specs/` |

A command that cannot be parsed with certainty gets no hint. `PI_DELIVERY_HINTS=0` turns them off.

## Done check (`PI_DONE_CHECK`)

When the agent closes with "done", this compares the claim with what the session changed and what ran after the last change
(`src/delivery/doneCheck.ts`). It never blocks a call.

| Mode | Effect |
|---|---|
| `audit` (default, and any unknown value) | Only writes its verdict to a log. Neither the agent nor you see anything |
| `guide` | Sends the agent back to work with the open items, at most 3 times per prompt and once per item |
| `off` | Nothing |

What counts as open, always looking only at what happened in this session:

- code changed in a project with a build or tests, and no build or test run followed, or the latest one failed. The project is
  read from the nearest manifest above the changed file. Any test run counts; it does not have to be the whole suite. For a
  piped run (`npm test | tail`) the printed summary decides;
- a UI file changed, and neither `verify_web` nor a Playwright test looked at it. A public address counts only
  after a push or deployment;
- a push whose CI result was not checked, or code changed after it. No CI counts as settled;
- a deployment that `verify_deploy` did not check;
- a stand-in that is still in the file, or a hand edit on a server (see "Delivery hints").

A message that itself says something is not done, pending or blocked is an honest answer and never questioned. What a
subagent changed or ran is not visible here: its own changes are not questioned, and checks it ran for your agent's changes
do not count, so your agent may have to say who ran them. The check never tells the agent to go ahead with
something you may want to decide, such as a deployment.

The log is `~/.pi/pi-engineering/done-check.jsonl`, one line per "done", with the words that were read as a claim and the open
items. To see what `guide` would have raised:

```bash
jq -r '.new[]' ~/.pi/pi-engineering/done-check.jsonl | sort | uniq -c | sort -rn
```

## Concurrency caps, cooldown scope and stall detection

- Scheduler caps use catalogue `active_limit` (or `x_active_limit`, else `slots`) only when the backend supplies an authoritative provider/endpoint and model route. Requested model hints and pins are not proof of the eventual route. Unknown routes, including the default production path where routing happens after dispatch, use configured limits; provider-only observations become unknown if that name has described multiple endpoints. Zero capacity blocks automatically limited model tasks, but does not block local process/validation/integration tasks. Explicit `PI_ENGINEERING_MAX_PER_ROLE` and `PI_ENGINEERING_MAX_AGENTS` settings remain authoritative. The separate process-wide admission controller retains its configured concurrency and reserved slot policy, with `PI_GATEWAY_MAX_CONCURRENCY` taking precedence over catalogue-derived capacity.
- A 429 cools down only the model (or route) it named. It parks the whole process only when the gateway says `scope: "global"` or `"caller"`, or when the refusal names no model.
- A model turn that streams no first token for `PI_GATEWAY_FIRST_TOKEN_STALL_MS` (default 15 minutes), or then goes `PI_GATEWAY_STREAM_STALL_MS` (default 5 minutes; `0` disables) between tokens, ends as a transient stream failure, so resume and retry accounting apply. A slow turn that keeps streaming never stalls. The 60 minute worker-inactivity watchdog remains for long-running tool commands.
- The scheduler pass loop is event-driven: it wakes when a task settles and otherwise ticks once a second.

## Worker transcripts and runtime log caps

Every worker session (implementer, reviewer, repair, planner) is persisted as
JSONL under the runtime state directory, never in the repo or a candidate
worktree:

    <PI_ENGINEERING_STATE_DIR>/worktrees/<worktree-id>/transcripts/<missionId>/<executionId>.jsonl

Records: session header (role, model), messages (role, model, stop reason,
tokens, timestamps), tool calls, tool results (truncated, with the error
category on failure) and a per-turn line (stop reason, tool-error category,
tokens). Secrets (bearer tokens, `password=`, API keys) are redacted. Each turn
also emits a `Turn ended: stop=<reason> tool_error=<category>` worker activity,
persisted as a `mission.obs.worker` event, so stop-reason and tool-error rates
can be computed per worker.

- `PI_WORKER_TRANSCRIPTS` (`on`|`off`, default `on`).
- `PI_WORKER_TRANSCRIPT_MAX_BYTES` (default 5 MiB): per-file cap; the file rotates
  to `<file>.<timestamp>.<n>`; earlier generations are never overwritten or deleted
  (prune old rotations yourself).
- `PI_WORKER_TRANSCRIPT_TOOL_CHARS` (default 4000): cap per tool argument/result.

Transcripts are keyed by the mission's state worktree (the orchestrator's identity), then
by mission id. Redaction is key-aware (password/secret/token/api key/authorization/cookie
values in JSON and `KEY=value` lines), covers Basic/Bearer headers, URL userinfo and
sensitive query params, known token prefixes, prose ("password is X") and PEM blocks.
The per-turn line does not count as worker activity for the inactivity watchdog.
runtime.jsonl rotation never overwrites: each rotation gets a fresh `.<timestamp>.<n>` name and concurrent processes rotate one at a time under a `<file>.rotate.lock` sidecar. A rotation failure is reported as a telemetry warning and the live file keeps growing until it is fixed; rotated files are never deleted automatically.

The worktree janitor must leave `transcripts/` alone; nothing deletes rotated transcripts automatically.

`sessions/<id>/runtime.jsonl` is capped: it rotates to `runtime.jsonl.<timestamp>.<n>` (never overwriting older rotations) at
`PI_RUNTIME_LOG_MAX_BYTES` (default 10 MiB). `lease.contended` is logged once per
(resource, holder); repeats are counted and a `lease.contended_summary` line
carries the counters every `PI_RUNTIME_CONTENTION_SUMMARY_MS` (default 5 min).

## Context budget for mission workers

A worker's context budget is the smaller of its role's budget (`ROLE_BUDGETS`,
`hardMaxTokens`) and 70% of the context window of the model it was routed to, so
a role is never planned for more context than its model holds: an implementer or
reviewer on a 32k-slot model gets 22,937 tokens, not 40k/64k. The window comes
from the model record (`contextWindow` in `models.json`, kept in step with the
gateway catalogue). If it is unknown, only the role budget applies and a warning
is shown. The budget is passed to the session as `maxContextTokens` and recorded
as `details.context_budget` (`tokens`, `roleTokens`, `contextWindow`,
`limitedBy`) on the worker result.

Mission worker sessions compact at 60% of that budget, keeping the recent window
the per-model compaction tuning computes (bounded to half the trigger on small
windows); the summary request is sent thinking-off like every worker request.
Operator (interactive) sessions are unchanged.

- `PI_WORKER_COMPACT_AT` (default `0.6`): fraction of the budget at which a worker
  session compacts. Accepts 0.1 to 0.95; anything else falls back to 0.6.

A provider error that says the prompt does not fit the context (HTTP 400
"context length exceeded", "maximum context length", llama.cpp "exceeds the
available context size", `context_length_exceeded`) is **not retryable**. The
worker compacts its prompt once and retries the turn once in a fresh session; if
that overflows too, the run fails with the structured error `context_overflow`.
Recovery classifies it as `TASK_BUDGET_EXHAUSTED` and plans
`CHECKPOINT_SPLIT_AND_REPLACE` (split the task into smaller ones) instead of
replaying it.

## Thinking off for mission roles

Mission implementers, reviewers and repair workers send thinking off on every
request, whatever the output allowance: `chat_template_kwargs.enable_thinking: false` (plus `reasoning_effort: "none"`
only for models with `compat.supportsReasoningEffort`; the InferWeave node
rejects unknown top-level fields). Hidden reasoning costs 8-13k
tokens per turn on the gateway models, and a worker makes dozens of turns. The
one-shot planner keeps thinking on. Interactive sessions keep thinking on for
ordinary turns; their compaction/summarisation turns and low-output-budget turns
use the same thinking-off payload as mission roles (`chat_template_kwargs` always,
`reasoning_effort` only with `compat.supportsReasoningEffort`). Each mission-role
request logs `thinking: off (mission role)`.

The policy applies to `openai-completions` models on providers `metabolomics`,
`beast`, `bender` (`PI_THINKING_OFF_PROVIDERS`) or hosts `llm.example.com`,
`llm.metabolomics.us`, `127.0.0.1`, `localhost` (`PI_THINKING_OFF_HOSTS`,
comma-separated; entries match `host:port` or the bare hostname;
`PI_THINKING_OFF_GATEWAYS` is the older name).

### Model override: qwen3.8-27b never runs with thinking off

Operator directive (2026-10-17): models whose id contains a `thinkingOnModels`
fragment keep their thinking under **every** rule above — mission roles,
compaction/summarisation, low-output-budget turns alike. The default fragment
list is `qwen3.8-27b`; override with `PI_THINKING_ON_MODELS` (comma-separated
fragments, lowercased; an empty value disables the default). Rationale: the
27B mission implementer, run thinking-off, stalled in repeated file-read loops
(APS `repeated_call` / `stale_tool_results`) and timed out on real missions;
the model needs its hidden reasoning. Each mission-role request on a protected
model logs `thinking: on (model override)` instead of the off notice.

## Planner/worker execution mode

`/mission` can split a mission across models by cognitive role. A planner turns
the mission into a validated DAG of bounded task contracts. Implementers then
carry out each contract in its own git worktree, in parallel where the
contracts are independent, and a reviewer judges every result. Roles resolve
through gateway aliases and capabilities, never model names. Escalation,
convergence detection and replanning are automatic. Design:
[`docs/specs/planner-worker-hot-model-routing.md`](specs/planner-worker-hot-model-routing.md).
Gateway contract:
[`docs/specs/planner-worker-inferweave-contract.md`](specs/planner-worker-inferweave-contract.md).

```bash
/engineering-mode            # show: auto (default) | planner-worker | single
/engineering-mode planner-worker
/engineering-status          # planner, workers, reviewer, attempts, escalations
/engineering-plan            # the contract DAG by layer
/engineering-workers         # contracts + per role/model telemetry + MODEL_TRANSITIONs
npm run bench:planner-worker -- --base-url http://localhost:8081/v1   # modes A-D
```

In `auto` mode, planner-worker runs only when all of these hold:

- the mission is a nontrivial engineering change;
- the gateway advertises role capabilities or aliases;
- the gateway can serve the planner and the implementer on distinct models.

Otherwise `/mission` runs the existing single-model orchestrator unchanged.

Configuration lives in `engineering.yaml` under `planner_worker:`. It covers
`mode`, `provider`, `concurrency`, `roles.<role>` (`capability`, `alias`,
`preferred_family`, `min_context`), `escalation` and `convergence`. State is
written to `.pi-eng/planner-worker/<mission>/state.json` and
`transitions.jsonl`. An interrupted mission resumes with
`/mission resume PW-<id>`. Contracts already merged into the mission branch
are kept and are not run again. Missions are bounded by attempts and
convergence (stall detection), not by wall-clock budgets. Route swaps on
InferWeave (`/iw/v1/routes/events`) are followed between requests, without a
restart.

### Git locks and recovery of planner-worker output

Worktree and promotion locks now live in the shared Git common directory's
`pi-engineering-locks/` metadata directory, outside Git's top-level safety scan.
Before upgrading mutating runtimes, drain their work and restart **all** older
processes that can mutate that repository. Mixed old/new mutation is unsupported:
new runtimes conservatively refuse an already-present legacy lock, but that
absence check cannot serialize an older process that acquires its old lock later.
The Git hard-link and symlink safety checks remain enabled.

A failed or unverified harvest retains its worker output and reports the worktree
path and branch. Failed mission workspaces are kept in full, including ignored
files. Replanning retains superseded workspaces even if a later plan succeeds,
and durably records their path, branch, and base before replacing contracts.
Reissuing a task ID refuses to overwrite an existing branch and instead names
its recovery location. Generic idle housekeeping leaves planner-worker workspaces
to their executor or explicit recovery; retained output consumes disk until then.
Resume refuses dirty, unharvested, or unmerged prior work instead of resetting or
deleting it. Inspect the named worktree and preserve its changes on a recovery
branch or integrate them deliberately. Save ignored artifacts separately or
explicitly commit them to the recovery branch. Then remove both the original
worktree directory and its branch and retry resume. Do not delete the state file or force-remove a
worktree merely to clear the recovery fence. Successful completion additionally
reruns the contract verification commands in the integrated tree before applying
the result to the checkout. Verification and review must leave that tree at the
same clean commit; source edits, new untracked files, or a changed HEAD fail
completion and retain the workspace. Application uses the verified commit ID
rather than a branch name that could move after verification.

## Individual commands

| Command        | Effect                                                        |
| -------------- | ------------------------------------------------------------- |
| `/mission inspect <id> [workerId]` | Inspect current worker/model routing, recent activity (last 20 summaries), changed files, tests, retries, recovery and blockers. Supply a worker ID to filter its activity. |
| `/mission why <id>` | Explains why a mission is not finishing: blocking task, failure category and reason, who holds the repository lease or custody (session and pid), cooldown scope and `nextActionAt`, retry counters, inherited failures, stranded branches, per-task typed usage (tokens, wall-time split, attempts, stream resumes, thinking), per-model error rollups (429, 404, connect-refused, stream stall, takeover, grammar 400) and the exact remedy command. Offline equivalent: `pi-engineering missions why --store <dir> <id> [--json]`. |
| `/mission pause <id>` | Pause one named mission (no live turn needed). Esc pauses the turn on screen; this pauses the mission you name. Its work is kept and only `/mission resume <id>` continues it. |
| `/mission G`   | Orchestration mission pipeline (intent → plan → execute → validate → review → complete). Esc pauses it; `/mission resume <id>` continues it and `/mission cancel <id>` ends it. |
| `/mission-status` | Show orchestration mission/task/execution status.          |
| `/herdr update [--check] [--os] [--host <host>]...` | Update every herdr fabric system (this machine and every enabled `herdr machine list` machine) without interrupting running sessions, by running the herdr-engineering CLI `herdr-eng update --json` (`HERDR_ENG_BIN`, else the fleet install `~/.venvs/herdr-engineering/bin/herdr-eng`, else `herdr-eng` on PATH). Progress goes on the status line; one notification ends it with a per-host table. `--check` changes nothing, `--os` adds OS packages, `--host` narrows (repeatable). See "`/herdr update`" below. |
| `/room [say <text> \| assign <agent> <text> \| rooms \| log [simple\|activity\|expert] [--after <sequence>]]` | Thin client over Herdr's room API (needs the `herdr:` block): project tree, current agents, attention inbox and a link to the full graph; post a message or assign work; `log` prints the room's events (simple = chat and finished or blocked tasks, activity adds every task change, expert adds sequence and event id) with terminal escapes stripped. No local state; closing Pi cancels nothing. |
| `/engineering-mode [m]` | Show or set the execution mode (`auto`, `planner-worker`, `single`). |
| `/engineering-status` / `-plan` / `-workers` | Planner/worker mission status, contract DAG, role/model telemetry. `-status` also shows the session's mission model (`model: X (operator pin)`). |
| `/engineering-model [auto]` | Show the model this session's missions use; `auto` clears the operator pin set by `/model`. |
| `/engineering-tools [lean\|all\|status]` | Show or switch which engineering tools the model sees this session (see "Lean tool set"). |
| `/engineer G`  | Full adaptive workflow (scout → implement → verify → review). |
| `/tournament G [n]` | Candidate tournament: n independent implementations, verify+review each, promote the deterministic winner (default 3, `--parallel` opt-in). |
| `/plan G`      | Decompose `G` into a dependency-aware task DAG (recorded in the ledger). |
| `/execute [plan]` | Execute a planned task DAG in dependency order via the engineer pipeline. |
| `/goal [options] -- <condition>` | Keep this session working until the condition holds. `/goal` shows it; `/goal pause`, `resume`, `clear`. See "Goal mode". |
| `/review`      | Fresh independent review of the latest candidate.             |
| `/challenge`   | Clean-room challenge of the current approach (fresh context, no prior reasoning). |
| `/verify [full]` | Detect a verification profile and run it, recording evidence (`full` = lint + test:full). |
| `/ledger [kind]` | Show work items + candidates + entities (optionally filter by `kind`, e.g. `/ledger finding`). |
| `/context`     | Show active context usage, ledger size, artifact count, budgets. |
| `/roadmap-status` | Show derived Roadmap 1.0 completion status for this repository. |
| `/engineering admission` | Show a live InferWeave admission-retry summary (retries, waited time, reasons, saturation). |

## Goal mode

`/goal` keeps the interactive session working, turn after turn, until a condition
holds. It adds no planner, workers or worktrees; use `/engineer` or `/mission`
for those.

```
/goal --check "npm run typecheck" --check "npm run test:unit" -- the ledger rejects duplicate event ids
/goal --max-turns 20 -- every TODO in src/ledger is resolved
```

After each turn the checks run in order in the session's working directory. If
one fails, its output goes back to the session and the next turn starts; no model
is asked. If all pass, a model judges the condition from the session's recent
output. A goal ends as **verified** when it had checks and as **judged** when it
had none, so a goal without `--check` rests on a model's opinion.

- `--` separates options from the condition and is only needed with options.
- `/goal` shows the state, turns, tokens, each check's last result and the last reason.
- `/goal pause` lets the current turn finish and stops a running check. Esc during
  a turn pauses the goal too. `/goal resume` continues, `/goal clear` removes it.
- Your own prompts always go first; the goal is evaluated when that turn ends.
- A goal set or resumed while something runs starts once the session is idle.
  If Pi refuses to start the turn (an expired login, say), the goal pauses.
- `/compact` during a goal turn cuts the turn off; the goal goes on afterwards.
- A goal pauses by itself after three turns without progress: same working tree,
  same failing checks, same verdict and no new tool call. It also pauses when
  the turn fails for good or when it cannot be evaluated twice in a row.
- `--max-turns` and `--max-tokens` are optional, hold across a resume and are not
  set by default. There is no time limit. Tokens include the evaluator's.
- `pi -p '/goal ...'` works: Pi exits when the goal stops, and the result is on stderr.

The goal is stored in `.pi-eng/goals/<session-id>.json`, so it survives
compaction, `/reload`, a runtime update and closing Pi:

- A resumed session shows its goal, with the turns and tokens used so far, and
  goes on after your next prompt or `/goal resume`. It does not start by itself.
  Closing Pi in the middle of a turn does not pause the goal.
- A reload that cuts off an evaluation starts it again.
- A forked or new session has no goal.
- When two Pi processes have the same session open, only the one that owns the
  goal continues it. The other shows `owned_elsewhere` and takes over once the
  owner leaves the session or its process ends. If the owner ran on another host,
  use `/goal resume` to take over.

The goal file is sealed with a key in Pi's agent directory (`goal-seal.key`).
If something else edits the file, the goal pauses with `changed_outside` when it
is next loaded and shows its checks; `/goal resume` accepts them. The same
happens when the key is gone. This notices an edit by the model's tools, but does
not stop a process that reads the key.

A goal grants no permission: every guard still applies, and a permission prompt
waits for you as usual. Checks come only from your command, never from the model.
The verifier's hang guard applies, so a check that goes silent for too long fails.

```yaml
# ~/.pi/agent/engineering.yaml
goal:
  evaluator_model: ""      # provider/id; empty means the session model
  no_progress_turns: 3     # 2 to 20
```

## External mission entry (AutoSpec adapter)

The `pi-engineering mission` subcommand is a JSON entry point for an external
system (AutoSpec) to hand Pi a mission and watch or stop it. It reads exactly
**one JSON object on stdin** and replies with exactly **one JSON object on
stdout**; errors are also JSON objects (see exit codes below). Pi stays the
mission's owner: submit creates the mission in `CREATED` (status `NEW`) and
acquires its lease for `ownerId`, returning the lease's fencing token.

```
pi-engineering mission submit  --store <dir>   < input.json   # create or re-confirm a mission
pi-engineering mission observe --store <dir>   < input.json   # read a mission snapshot
pi-engineering mission cancel  --store <dir>   < input.json   # cancel a mission
```

### Master switch and guard

The entry is **off unless `PI_AUTOSPEC_ENABLED` is set** (`1` or `true`). Without
it the command exits **2** and prints to stderr:

```
pi-engineering mission is off: set PI_AUTOSPEC_ENABLED=1 to use the external entry point
```

It never runs inside a mission worker: `assertRootMissionAllowed` refuses when
`PI_MISSION_DEPTH` is non-zero, so nested missions are not allowed.

### Submit

Reads a plain-JSON request object:

- **Required:** `ownerId`, `idempotencyKey`, `title`, `goal`, `repository`,
  `baseRef`.
- **Optional:** `userRequest` (defaults to `goal`), `workflowClass` (default
  `"engineering"`), `riskProfile` (one of `low`/`medium`/`high`/`critical`,
  default `"medium"`), `leaseMs` (clamped, see below), `constraints` (an
  optional array of strings).

`submit` is idempotent: the same `idempotencyKey` always names the same mission
(`MSN-ext-<sha256>`), across processes and restarts. Re-submitting an existing
mission under the same owner confirms its lease and returns `result:"existing"`;
a `leaseMs` it carries is clamped to at most the submission-receipt cap. A
`submit` whose idempotency key already belongs to another owner is rejected
with `{result:"conflict", missionId, reason:"the idempotencyKey belongs to
another owner"}` and exits **1**, writing nothing.

**Submission-receipt lease cap.** `SUBMISSION_RECEIPT_LEASE_MS` is **5 minutes**
(300 000 ms). Any `submit` `leaseMs` is clamped to at most this value so no
submit can grant a long-lived ownership receipt; `observe` and `cancel` do
**not** renew the lease. A runtime-held controller lease (24 h default) is a
separate concern, not granted by this entry point.

**Response** (exactly these fields):

```json
{ "result": "created" | "existing", "missionId": "MSN-ext-…", "ownerId": "…", "fencingToken": <int>, "status": "NEW", "canonicalState": "…" }
```

### Fencing tokens

Every later call must present the same `ownerId` and the fencing token returned
by submit. The token must match the store's **latest lease epoch exactly**: a
lower token is a superseded owner, a higher token was never issued, and either
is rejected as **`stale` with exit 1 and nothing written** (no read, no write).

### Observe

Request: `{ "missionId": "…", "ownerId": "…", "fencingToken": <int> }`.

Response: `{ "result": "ok", "mission": <snapshot> }` where `<snapshot>` is
the mission snapshot (tasks, findings, executions, classifications, lifecycle).
If the mission does not exist the reply is `{ "result": "not_found",
"missionId": "…" }` (exit **1**); if the owner or token is stale the reply is
`{ "result": "stale", "missionId": "…" }` (exit **1**).

```bash
# observe: read the mission snapshot
pi-engineering mission observe --store <dir> < observe.json # {result:"ok", mission:<snapshot>}
```

### Cancel

Request: `{ "missionId": "…", "ownerId": "…", "fencingToken": <int>, "reason": "…"? }`
(the `reason` is optional). Response: `{ "result": "cancelled", "missionId":
"…", "status": "CANCELED", "reason": "…" | null }`. Same `not_found`/`stale`
handling as observe (exit **1**).

### Exit codes

- **0** — ok.
- **1** — stale / conflict / not found (a valid request that could not be served).
- **2** — disabled (no `PI_AUTOSPEC_ENABLED`) or invalid request (bad JSON, missing
  field, bad subcommand, missing `--store`, invalid `riskProfile`, malformed
  `fencingToken`).
- **3** — the store could not be opened (missing/unreadable `orchestration.jsonl`,
  or the store refuses to run beside a live writer).

### Complete examples

```bash
# submit: create a mission and receive its fencing token
pi-engineering mission submit --store <dir> < submit.json # {result:"created", missionId, ownerId, fencingToken, status, canonicalState}
```

```bash
# observe: fetch the mission snapshot with the token from submit
pi-engineering mission observe --store <dir> < observe.json # {result:"ok", mission:<snapshot>}
```

## Optional AutoSpec DAG, design-gate evidence and quality law

Everything here is OFF unless an `autospec:` block exists in `~/.pi/agent/engineering.yaml`
(global) or `<repo>/.pi/engineering.yaml` (repo). There are no environment variables, and
with no block nothing from `src/integrations/autospec/` is imported, read or executed. The
`mission submit|observe|cancel` contract is unchanged.

```yaml
autospec:
  dag: {enabled: true}                  # global only
  design_gate:
    report: .autospec/reports/design-gates.json   # global only, repo-relative
    rules_file: /path/to/autospec-design/rules.yaml  # global only: Pi's own view of vlm/review rules
    ui_paths: ["src/ui/**"]             # global sets; a repo layer may only add
    require_for_ui: true                # a repo layer may only turn it ON
  quality_law:                          # global only, informational
    profile_file: /path/to/profile.json
    profile_id: web
    gate_files: [/path/to/quality-gate.json]
```

- **DAG ingestion**: `pi-engineering plan --store <dir> --from-autospec <file|dir>` (a file
  `{mission, tasks}` or a directory with `mission.json` and `tasks.json`). Refused unless
  `autospec.dag.enabled: true` is set in the global config; a repo layer cannot enable it. It maps
  `autospec.protocol.mission/task.v1` records to plan tasks (`depends_on` = prerequisites), keeps
  repo-qualified issue refs (`owner/repo#N`, from the `autospec.issue_refs` extension) in
  `execution_requirements.autospec` so they are covered by the plan digest, and fails closed on cycles
  (iterative, at most 2000 tasks), missing dependencies, unknown *required* extensions,
  `autospec-managed` executors, started work, odd task ids, and surfaces that are wildcards, `~`,
  control characters or under `.git/`, `.pi/`, `.autospec/`. The plan then goes through the same T03
  plan-review gate and policy as any other plan. Like the standalone plan it stops before any worker
  starts; Pi stays the execution authority.
- **Design gate evidence**: Pi never runs the design gates. It reads the report AutoSpec's
  `autospec-design-gates.sh` wrote, **from the commit under evaluation** (`git show <sha>:<report>`);
  an untracked or edited worktree copy is ignored. It recomputes the verdict from `gates[]`
  (a failed `severity: blocker` gate blocks whatever its `blocking` flag says) and requires every
  `auto` rule in Pi's vendored table (or the operator's `rules_file`) to be present. The report must
  name the commit it was produced for (`commit_sha`, or a `design-gates.commit` sidecar); that commit
  must be the evaluated commit or an ancestor with no UI-path change since (the report cannot name its
  own commit, so it is normally committed one commit later). SKIPPED, missing, stale, unbound,
  malformed or incomplete reports are "not run" / unavailable, never a pass. `vlm` and `review`
  rules are an advisory checklist.
  With `require_for_ui: true` the interactive completion gate blocks a UI change without valid
  evidence, **and so does the orchestrated-mission completion gate**: it evaluates the candidate commit
  (`CandidateEvidenceIdentity.candidateSha`) against the changed UI paths, synchronously, from a
  committed report. A mission with several repository candidates is blocked rather than skipped.
  Without `require_for_ui` the item is shown but never blocks. A malformed `engineering.yaml` (either layer)
  counts as configured and blocks; it never silently switches the gate off. `ui_paths` are case-insensitive
  anchored globs (`*` within a segment, `**` across; `dir/**` also matches `dir` itself; `? [ ] { }` are
  rejected; use a leading `**` segment to match a file name at any depth). `report` must end in `.json`.
- **Attestation (recommended)**: set `design_gate.attestation_key_file` (global only) to an ABSOLUTE
  path of an owner-only (mode 0600) regular file, not a symlink, outside the repository, its top level
  and every linked worktree; anything else is rejected. The report must then be accompanied, in the same commit, by
  `design-gates.sig` = hex HMAC-SHA256 over `<commit_sha>\n<sha256 hex of the report bytes>`,
  produced by the operator's trusted runner. Without a key, provenance is only "committed": a worker
  that can commit can still commit a forged report. That is a residual trust assumption, not a fix.
- **Quality law**: the profile's Constitution `quality_gates` are listed in the finalization
  output as "not verified".

## Mission worker tools

Mission implementer and repair workers get `read`, `edit`, `write`, `bash`,
`repo_search` and `tests_for`. `read` prefixes every line with its line number.
`edit` first tries Pi's exact match; if that misses, it retries with
whitespace-normalised matching (trailing whitespace, indentation width, CRLF)
and applies the edit when exactly one place matches, re-indenting the
replacement to the file. When nothing or several places match, the error quotes
the closest candidate lines with line numbers. Implementers have no ledger,
artifact or `checkpoint_progress` tools: they commit when a step is done, and
the broker harvests uncommitted work and derives the checkpoint from the branch.
Scouts and reviewers keep their read-only semantic tools.

## Repair rounds and the degeneration guard

- One repair contract per round: all open blocking findings go to a single repair implementer task whose objective lists every finding (id, severity, file:line, summary, suggestion). Each finding is still resolved or left open individually after the round. The round limit is unchanged (`maxRepairRounds`, default 2).
- `blocker`, `critical`, `blocking` and `high` findings block completion, except that a `high` `missing_tests` or `spec_gaps` finding is recorded on the mission as non-blocking (`major`, still visible). A `request_changes` verdict with only non-blocking findings still starts a repair round. Each finding is resolved by the next review: one it still reports stays open and is re-sent, without a duplicate row.
- A failed integration is re-merged onto the current base up to twice before the mission stops; no LLM repair task is created for a merge conflict or infrastructure failure. Gates that ran and failed on the candidate (validation, review, or integration checks classified VALIDATION_FAILED) become a code-repair task.
- Worker degeneration guard defaults are 2000 narration tokens before the first action and 4000 tokens without progress (`PI_GUARD_MAX_NARRATION_TOKENS`, `PI_GUARD_MAX_REASONING_TOKENS`). The first trip steers inside the same session with a short corrective turn; only a second trip restarts a fresh session. Reviewer sessions no longer receive the Tool Transition Rule.

## Tool-call guard

The extension guards the session's own tool calls (`src/guard/toolCallGuard.ts`,
on by default):

- An identical tool call (same tool, same arguments) repeated more than
  `PI_REPEATED_TOOL_CALL_LIMIT` times in a row (default 8) is blocked. A single
  read-only status query (`gh pr checks`, `gh run view`, `git status`,
  `squeue`, …, optionally after `sleep N &&`) is polling and gets ten times
  that limit.
- An identical call that also returned a byte-identical result
  `PI_TOOL_CALL_IDENTICAL_RESULT_BLOCK` times in a row (default 3) is blocked
  before that limit. A result that differs starts the count again, and status
  polling is exempt. `0` leaves only the limit above.
- When a blocked identical call is regenerated again anyway, after
  `PI_TOOL_CALL_TERMINATE_AFTER_REPEATED_BLOCKS` consecutive blocks (default 3)
  the block also sets `terminate`, which stops the agent loop after the current
  tool batch instead of giving the model another turn to repeat it. A session
  regenerated one blocked call ~600 times, burning a turn per attempt; the
  termination ends that. Any other tool call in between resets the counter.
  Set the knob to `0` to keep the historical block-only behaviour. The
  timeout-refusal block (below) never terminates: it is a course-correction
  hint, not a hard stop.
- A bash test/build command (`npm test`, `cargo build`, `make`, … at command
  position) with no explicit `timeout` gets `PI_BASH_TEST_TIMEOUT_SEC`
  (default 3600). This is a wall-clock limit: the hook cannot observe output
  activity. Pass an explicit `timeout` for longer builds.
- A command that just timed out is refused when re-run unchanged, unless the
  re-run raises its `timeout`; the refusal expires after three other tool
  calls. A user abort (Esc) never blocks a re-run.

`PI_TOOL_CALL_GUARD=0` turns the guard off.

Env knobs: `PI_TOOL_CALL_GUARD`, `PI_REPEATED_TOOL_CALL_LIMIT`,
`PI_BASH_TEST_TIMEOUT_SEC`, `PI_TOOL_CALL_TERMINATE_AFTER_REPEATED_BLOCKS`,
`PI_TOOL_CALL_IDENTICAL_RESULT_BLOCK`.

## Getting unstuck

After some bash calls the extension appends one line of advice to the result
(`src/guard/unstuckGuidance.ts`, on by default). It never blocks or changes a
call. Quoted text, heredocs and search patterns do not count as commands, and a
command that does not parse cleanly gets no advice.

| What happened | Advice |
|---|---|
| `gh pr checks` exited with 8 | The checks are pending, not failed: wait once with `--watch`. |
| A single command failed because it rejected an option or argument | Read its `--help`; do not guess flags. |
| A build or test run in the foreground over `ssh` hit the tool timeout | Run it detached and read the log. |
| A command printed a credentials file (`.env`, `~/.aws/credentials`, `~/.config/gh/hosts.yml`, `~/.config/herdr-engineering/secrets/*`), not a template such as `.env.example` | Do not repeat its values. |

`PI_UNSTUCK_GUIDANCE=0` turns it off.

### Work status row: idle-session limit

The compact work status row names every session with a live run, then at most
`execution.status_idle_sessions` idle sessions (unresolved work, no live run),
most recently active first, and collapses the rest into `+K idle`. YAML only
(`.pi/engineering.yaml`), default 3, range 0..50; an out-of-range value falls
back to the default. Live sessions are never hidden. `/summary <session id>`
shows one session's tasks, attempts/retries, live runs and last activity (PRs
appear once a PR source is wired; the work projection itself carries none).

### Worker tool-loop guard

Mission workers have their own cross-turn guard (`src/workers/toolLoopGuard.ts`).
When `execution.tool_loop_limit` (YAML, default 3, range 2..100) consecutive
completed tool calls are the *same call*, the worker is stopped and fails with
`error: "tool-loop"` (summary and `details.tool_loop` give the tool, the count and
the truncated last arguments; the ledger's `agent.failed` event carries both), so
the mission can retry or re-route. "Same" means: same tool, same arguments after
whitespace collapsing and key sorting, AND the same result text and error flag.
For `bash`, a short scratch file the command itself creates (bare name, stem of
at most 4 characters, target of `>`, `>>` or `tee`; e.g. `cat > pa.mjs <<EOF`) is
masked, so commands differing only in that name compare equal. Any file-changing
tool call (`edit`, `write`, ...), a different tool, different arguments or a
different result resets the count, so polling with changing output, re-running
tests after an edit and reading different files never trip it.

## Primary worktree guard

The extension enforces the one-agent-one-worktree rule (AGENTS.md: each agent
works in its own git worktree and never runs `git checkout` / `git switch` /
`git reset` in a directory it does not own). Until this guard existed the rule
was prose: a long-running session worked directly in a repository's PRIMARY
checkout (the main / production worktree) while another session carried
uncommitted work there; a force-switch destroyed the work, and a mission in
the same checkout planned against a base that kept moving.

`src/guard/primaryWorktreeGuard.ts` (on the `tool_call` hook, on by default)
blocks the session's own **mutating** calls against any git repository's
primary checkout:

- `write` / `edit` to a path in the primary checkout;
- bash `git` commands that change its state (`commit`, `checkout`, `switch`,
  `reset`, `merge`, `rebase`, `cherry-pick`, `am`, `apply`, `stash` (except
  `list`/`show`), `add`, `rm`, `mv`, `restore`, `revert`, `update-ref`,
  `gc`/`prune`/`clean`/`filter-branch`, `replace`, `notes` (except `list`),
  `tag <name>` or a tag write flag (`-d`/`--delete`, `-f`/`--force`,
  `-a`/`--annotate`, `-m`/`--message`, `-F`/`--file`, `-s`/`--sign`,
  `-u`/`--local-user`), `branch <name>` or a branch write flag
  (`-d`/`--delete`, `-f`/`--force`, `-m`/`-M`/`-c`/`-C` move and copy,
  `-u`/`--set-upstream-to`, `--track`, `--unset-upstream`,
  `--edit-description`), `config` settings);
- bash writes into it (`> f`, `>> f`, `tee f`, `sed -i … f`, `mv`/`cp` into
  it).

Each mutating invocation is judged **where its own segment runs**, not where
the command started: `cd <own-worktree> && git push && git -C <primary> log`
leaves the `push` allowed and blocks only a mutating tail aimed at the primary.
The block reason names the culprit segment, so a compound command says which
step to move rather than refusing the whole line.

Read-only inspection (`git status`, `log`, `diff`, `show`, `fetch`, `ls-remote`,
`cat-file`, `for-each-ref`, `rev-list`, `merge-base`, `reflog`, `grep`, a bare
`git tag`, `git remote -v`, …) and worktree management (`git worktree
add|remove|list|prune`) stay allowed — that is how a session observes the repo
and **leaves** for its own worktree — with one exception: `git worktree remove`
of the directory the session is **running in** is refused. A session whose
working directory disappears cannot run another command — every later shell
call fails with `Working directory does not exist`, and it cannot even `cd` out
— so the removal has to be done from a directory that is not inside it, after
the session is elsewhere or finished. A `branch`/`tag` command whose flags are
all listing filters (`--merged`, `--no-merged`, `--contains`, `--points-at`,
`--show-current`, `--format`, `--sort`, `-a`, `-r`, `-v`, `-l`) lists, whatever
words follow them — they are patterns, base refs, or flag values; a flag this
list does not know stays blocked. The block reason tells the model the
escape hatch: `git worktree add <sibling-dir> -b <branch> origin/<base>`; when
the session's own worktree is gone (it removed it, or it was cleaned up) the
reason says so and gives the command that gets one back.

A `git` command is recognised by the word itself (`git`, `/usr/bin/git`,
`./git`) and by a verb git actually knows: a path segment
(`gh api repos/<owner>/<repo>/git/refs/…`), a filename (`rm /tmp/x.git`), a
branch name (`-b fix/…-git-…`) and prose (`echo "--- git: what is X ---"`) are
not commands — matching them as ones blocked the very `git worktree add` the
message above recommends, and blocked ordinary `echo` separators. Quoting is
stripped rather than skipped, so `sh -c 'git commit'` is still caught, a verb
inside a quoted argument (`grep "git push" README.md`) is still treated
conservatively, and an unknown verb at a real command position (`git what`)
stays blocked in case git grows a mutating verb this list predates.

Knobs (set before starting the session):

- `PI_ENG_PRIMARY=1` — this session is authorized to work in primary
  checkouts (production ops: deploys, docker, branch inspection that must
  happen in the production tree).
- `PI_ENG_WORKTREE_GUARD=0` — disable the guard entirely.
- `PI_ENG_BRANCH_TEARDOWN=0` — also refuse the one state change the guard
  allows on proof: deleting a **local branch** that is merged into the base and
  checked out in no worktree. That is the convention's end-of-life step — merge,
  then clean up the branch you created — which had no in-session route at all
  beyond restarting with `PI_ENG_PRIMARY=1`. Landing is proved three ways:
  ancestry (nothing of the branch is unreachable from the base), patch ids
  (`git cherry` reports nothing new), or the **landing commit** — a commit the
  base gained since the branch forked whose subject names a pull request and
  whose content for every path the branch touched equals the branch's
  (`Title (#884)`, what a squash merge writes). The third is the only proof a
  squash merge can satisfy at all: folding several commits into one leaves every
  commit of the branch ahead of the base and every patch-id unmatched, so `git
  cherry` reporting `+` is what that merge looks like, not evidence of unmerged
  work. Content alone is not accepted — it cannot see a commit that changes
  nothing, so it cannot carry "nothing is left behind" by itself — which is why
  the landing commit has to name the request it folded. Any name in the delete
  that fails the proof blocks the whole command, and the reason says which
  proofs ran and what each found.

The bash checks are best-effort (no full shell parsing); an unrecognized
mutating form is a gap to close when it bites, not a contract hole. `git -C`,
`--git-dir` and `--work-tree` are all read as naming the checkout, so the
`--git-dir=<primary>/.git` form that once routed around the guard does not.
The runtime's own in-process git operations (mission workers run in candidate
worktrees; integration, janitor) do not go through the tool-call hook and are
unaffected.

## Review-only model guard

Mission roles are routed by capability, and a reviewer role is read-only **by
routing** (`readOnly` / `independent` in `src/lifecycle/types.ts`). An
interactive or handoff-resumed session skips that routing: it runs on whatever
`/model` pinned, and nothing reconciled the pin with "may this model mutate".
That gap is how a session pinned to a review-only model implemented and merged
a change it should only have reviewed (#725, squash `599c06d0`).

`src/guard/reviewOnlyModelGuard.ts` (on the `tool_call` hook, **opt-in**) blocks
the session's own mutating calls while its model is on the review-only list:

- `write` / `edit`;
- bash `git` commands that change repository state — the same verb list the
  primary worktree guard judges, with the culprit segment named;
- bash writes (`> f`, `>> f`, `tee f`, `sed -i … f`, `mv`/`cp`);
- `gh pr merge`, the step that actually landed the incident, and the one
  non-git verb this guard knows. `gh pr view|checks|review` stay allowed:
  reviewing is what such a model was pinned for.

Read-only tools, `git status`/`log`/`diff`/`fetch`, `git worktree` management,
tests, builds and linters stay allowed — a reviewer has to be able to run the
code it is reviewing. `gh pr merge` is recognised at a command position, so
`echo "then gh pr merge --squash"` and `grep 'gh pr merge' docs/` are prose
about a command, not a merge.

**Which model.** The call's own `ctx.model`, which Pi resolves at call time, so
a mid-session `/model` switch is seen by the next call. `PI_MODEL` /
`PI_PROVIDER` are only the fallback: Pi sets those on a bash **child's**
environment, not on its own `process.env`, so a session's own environment
carries them only when it inherited them from whatever launched it — for a pane
started out of another Pi session, that is the *parent's* model. Every block
reason names the model it judged, so an inherited value is visible rather than
silently in control. A model with no provider stated never matches a
`provider/id` entry: without proof of *which* model this is, the guard does not
block.

Configuration (a list of `provider/id`, or a bare `id` that matches that id
behind any provider; ids compare as written):

```yaml
# <agent dir>/engineering.yaml
models:
  review_only:
    - anthropic/claude-opus-4-8
```

Knobs:

- `PI_ENG_REVIEW_ONLY_MODELS` — comma-separated list that **replaces** the file's
  (an operator's live override, read at activation).
- `PI_ENG_REVIEW_ONLY_GUARD=0` — disable the guard entirely, for a session that
  must implement on such a model. The block reason says so.

No list means no control effect, so the default is inert and existing sessions
are unaffected. A `models:` block that is malformed — a scalar instead of a
list, a non-string or non-`id` entry, a key this loader does not own — turns the
layer **off** and prints a note, rather than guarding some of the models the
operator meant to guard. The file is read asynchronously after activation, so
the guard is inert for the first milliseconds of a session and armed when the
read lands; the env list is live immediately.

The bash checks are best-effort, as in the primary worktree guard: an
unrecognized mutating form is a gap to close when it bites. Sessions the runtime
spawns (mission workers) load the same extension, so a model on this list cannot
implement there either.

## Task Contract gate (task discipline)

A **Task Contract** is a trusted, versioned snapshot of what one task is allowed
to touch: its objective, the roots it may read, the roots it may write, the
remote hosts it may contact, the external effects (push, CI dispatch, deploy,
restart) it may cause, and its acceptance criteria. It is written by the
operator or the control plane — never by the model — and the gate in
`src/taskDiscipline/` judges every tool call against it **before** the call
executes.

The gate registers its own `tool_call` and `user_bash` handlers, so it does not
inherit the lifecycle controller's two gaps: that controller skips non-mutating
tools (reads, MCP/custom tools) and auto-allows when the session is unattended.
Here every call is judged, reads included, and `!bash` typed by the operator
goes through the same engine (a blocked `!bash` returns a synthetic failed
result instead of running).

Knobs (set before starting the session):

- `PI_TASK_DISCIPLINE` — `off` (default) | `audit_only` | `enforce_diagnostic` |
  `enforce_all`. A value that is not one of those is treated as `enforce_all`:
  a typo must not weaken enforcement.
- `PI_TASK_CONTRACT_FILE` — path to the contract JSON. In an enforcing mode a
  missing, unreadable or invalid contract **locks the session down** (nothing
  readable, nothing writable) rather than falling back to "allow everything".
- `PI_TASK_DISCIPLINE_LOG` — append-only JSONL of every decision (allow, deny,
  would-deny) with the task id, contract revision, contract hash, rule and a
  secret-redacted command. Defaults to `decisions.jsonl` next to the contract.

The contract file and the decision log are always added to the contract's
`protectedPaths`, and so is the contract's directory — unless it overlaps a
`writeRoots` or `scratchRoots` entry (as in the example above, where the scratch
root sits inside the contract directory), because protecting it there would
swallow the whole tree the task may write in. The agent therefore cannot rewrite
its own authorization or its own record — a write to a protected path is denied
with `write.protected`.
The file is re-read when its mtime or size changes, so an operator amendment
takes effect on the next tool call and the new `policyRevision` appears in the
log; a rewrite that tries to *widen* an investigation contract is rejected at
parse time and the provider substitutes the lockdown contract immediately, so
self-approval is impossible even with filesystem access — the agent loses access
instead of gaining scope.

What each mode enforces:

- `audit_only` — nothing is blocked; a call the contract forbids is logged as
  `would_deny` and the agent is told it is not protected. Use it to learn a
  contract's false-block rate before turning it on.
- `enforce_diagnostic` — blocks only while the **contract's** mode is
  `investigation` or `review`, which is the tier the spec calls strict
  diagnostic: read-only work must not deploy or ship data anywhere.
- `enforce_all` — blocks in every contract mode.

Rules the engine can deny with (each decision names its rule id): `read.outside_roots`,
`write.outside_roots`, `write.protected`, `write.readonly_mode`,
`exec.outside_roots`, `host.not_allowed`, `host.unresolved`,
`effect.container.not_granted`, `effect.privileged`, `command.unclassified`,
`path.unresolved`, `tool.not_allowed`, `shell.no_command`, `shell.powershell`,
`write.no_path`, `engine.error`. Commands are classified, not pattern-matched:
the classifier expands `sh -c`, `bash -c`, `eval`, `$(…)`/backticks, pipes,
`xargs`, `find -exec`, `sudo`, `make` targets, `npm run` scripts, Python/Node
scripts, `docker`/`podman` runs, and the remote verbs `ssh`, `scp`, `sftp`,
`rsync`, `curl`/`wget` with a write verb, `git push`, `gh workflow run`,
`kubectl`, `terraform`. Paths are canonicalised before comparison, so `..`,
`~`, unexpanded `$VAR` and symlinks that walk out of a read or write root are
caught (`path.unresolved`, `write.outside_roots`). An effect the classifier
cannot identify is denied in an enforcing mode (`command.unclassified`) instead
of being waved through.

Denials are also loop-aware: more than three enforced denials of the same rule
inside ten calls marks a policy incident, and further block messages tell the
agent to stop retrying and report what is blocking it — the route out is an
operator amendment, never another path around the rule.

Enabling it for one mission, end to end:

```sh
mkdir -p ~/task-contracts
cat > ~/task-contracts/peak-picking.json <<'JSON'
{
  "taskId": "demo-peak-picking-001",
  "objective": "Diagnose the local LC-MS peak-picking discrepancy from code, fixtures and logs; report root cause with reproducible evidence.",
  "mode": "investigation",
  "policyRevision": 1,
  "readRoots": ["/Users/me/IdeaProjects/cdf2ms"],
  "writeRoots": [],
  "scratchRoots": ["/private/tmp/peak-picking"],
  "allowedHosts": [],
  "externalEffects": [],
  "acceptanceCriteria": ["Reproduce locally or name the blocker", "Name the defect with file and test evidence"]
}
JSON
PI_TASK_DISCIPLINE=enforce_diagnostic \
PI_TASK_CONTRACT_FILE="$HOME/task-contracts/peak-picking.json" \
  pi --no-extensions --extension /absolute/path/to/checkout/extensions/index.ts
```

(One runtime per session, as above: `--no-extensions` plus the checkout, or the
installed package with the two variables in the environment — not both.)

In that session `scp ./peaks.mzML strange-host:/data/` — and the `rsync`,
`curl -T`, `git push` and `gh workflow run` equivalents — is denied before
execution, the denial lands in `decisions.jsonl`, and the agent is told to
continue with local reads; the investigation does not stop. `write` anywhere is
denied (`write.readonly_mode`, because the contract has no `writeRoots`). To let
it patch the fix, the operator raises `policyRevision`, adds `writeRoots` and
the mode changes to `implementation` — the model cannot do that itself.

Mission workers of a gated session are gated too, under a **narrowed child
contract** rather than the parent's: their write roots are the worktree the
scheduler allocated them, their external effects are empty (they propose, the
host executes), they may reach an allowed host only if the parent itself had
`remote_read`, and a read-only role is capped at `review`. A worker whose
request cannot be expressed inside the parent's scope — an implementer under a
`review` contract, or a worktree outside the parent's write roots — is refused
before any model call (`error: task-scope-refused`) instead of being handed the
parent's wider scope.

**What the gate cannot promise** (see `docs/operations/task-discipline.md`):
it is a preflight check inside the Pi process, so it covers calls that come
through Pi's `tool_call` / `user_bash`. A shell the agent reaches outside those
hooks, a compiled binary that opens its own socket, or a local root shell
bypass it. Defence in depth for indirect exfiltration in strict diagnostic mode
relies on the Linux sandbox the control plane can start (`collab-sandbox.sh`
profile `task-restricted-v1` with `--unshare-net` plus the
`collab-egress.py` host allowlist); **macOS has no equivalent today**, so a
local macOS session gets preflight gating only and must not be described as
isolated.

## Recovering an interactive turn after the gateway wait is spent

Pi retries a failed turn three times, and the gateway wrapper waits a short transient out for about five minutes (fifteen with alternate-model advice). Before this, a turn that failed before any output after that ended and sat until the operator typed "retry".

`SettleRecovery` (`src/gateway/settleRecovery.ts`) is the last settle-boundary handler. When a turn failed with a retryable error and nothing was written, and no earlier handler continued it, it continues the turn after a paced wait: 30 s doubling to a 5 min cap with jitter, or the gateway's own advertised wait (up to 10 min) when that is longer. The wait is taken by the gateway wrapper, so Esc stops it.

It never retries a final refusal (`do_not_retry`, `fix_request`, unknown model, context overflow, oversize body, exhausted quota or spend limits) or an abort, and it does nothing for a model whose requests bypass the wrapper. A successful assistant message, a completed turn, a model switch, an abort or a new or reloaded session starts a fresh budget; giving up does not (a later failure with no successful message in between is given up on at once). A failure it does not recover (a context overflow, an oversize body, a final refusal), an operator decline or an unpaced model also ends the episode, since those are handed to someone else. It gives up after 150 attempts or the shared retry window (12 h), whichever comes first, and says so in the telemetry line. A turn cut after output has begun stays with `AfterOutputRetry`.

| Variable | Effect |
|---|---|
| `PI_SETTLE_RECOVERY=0` | Turn the handler off. |
| `PI_SETTLE_RECOVERY_HORIZON_MS` | Give up this long after the first failure. Defaults to `PI_GATEWAY_MAX_ELAPSED_MS`. |
| `PI_SETTLE_RECOVERY_BASE_MS`, `_CAP_MS` | First wait and the longest wait. |
| `PI_SETTLE_RECOVERY_MAX_ATTEMPTS` | Continues per episode. |
| `PI_SETTLE_RECOVERY_INSTANT_FAILURES` | Give up after this many consecutive failures with the same error text, zero tokens and a duration under `_INSTANT_MAX_MS` (default 5; `0` turns the check off). A deterministic upstream fault, not an outage; 429/5xx, timeouts, connection errors and gateway capacity advice are never counted. |
| `PI_SETTLE_RECOVERY_INSTANT_MAX_MS` | What counts as an instant failure (default 2000). |
| `PI_STREAM_DROP_RETRY_MS` | Wait before the first retry when an episode starts with "Stream ended without finish_reason" (default 3000, plus up to half of it). Later retries use the normal schedule. `0` turns the quick retry off. |

## Resuming a worker after a cut stream

When a worker's model stream is cut ("Stream ended without finish_reason", a
dropped connection, a link cut) AFTER tool calls ran, the session is kept. The
failed partial assistant message is dropped from the agent's history
(`session.agent.state.messages`), every executed tool call and its result stays,
and the turn is re-issued with `session.agent.continue()` on the same model
after the usual transient backoff. Nothing is replayed, so side effects run once.
The same history edit backs the interactive `afterOutputRetry` extension
(`src/inference/streamResume.ts`).

- At most `PI_STREAM_RESUME_MAX` resumes per execution (default 3; 0 disables).
  The next cut settles as `truncated_after_progress` as before.
- Each resume is a status notice and an activity event, and the execution's
  usage carries `streamResumes`.
- A cut before any tool call is unchanged: the attempt is retried in a fresh
  session without consuming an attempt.

## Cache and cadence knobs (env)

A default TTL is a guess about one machine's latency. When it is wrong, retune
it in the environment instead of editing an installed release: a release under
`~/.local/share/herdr-engineering/pi/releases/<rev>` is immutable by
construction, and an in-place edit there makes `stage-release.py --describe`
refuse the release ("Managed release is dirty"), so fleet status reports the
host's installed revision as `MISSING` and the next rollout discards the edit.

Set before starting the session; each is read once at startup, and a value that
is unset, unparseable, or under its floor leaves the default in place — a typo
never turns a cache into a stampede.

| Variable | Default | Floor | What it gates |
| --- | --- | --- | --- |
| `PI_ENG_HEALTH_TTL_MS` | 30000 | 1000 | cached gateway model readiness (`src/models/health.ts`) |
| `PI_ENG_WORKSPACE_TTL_MS` | 30000 | 1000 | panel workspace/branch cache (`src/panel/feeders/WorkspaceFeeder.ts`) |
| `PI_ENG_STORAGE_PROBE_MS` | 30000 | 1000 | recovery probe cadence while paused on disk pressure (`src/resilience/storagePressure.ts`) |
| `PI_ENG_SNAPSHOT_PUBLISH_MS` | 750 | 50 | minimum interval between internal live-view snapshot publications (`src/runtime/EngineeringRuntime.ts`) |

The helper is `envTtlMs` (`src/core/envKnob.ts`); a knob's floor is chosen per
cadence, because a snapshot interval and a health probe are not nervous at the
same rate. Fractional input floors down.

## Verification commands

`/verify` and the mission validators run the repository's own checks. npm
`typecheck`/`check`, `test` and `build` scripts win when declared (npm's
`no test specified` placeholder does not count); otherwise the root's
`Cargo.toml`, `go.mod`, pytest configuration or `Makefile` decide, also in a
mixed repository whose `package.json` only carries lint/format scripts. Each
command runs in its own process group, killed after 15 minutes without output.
When Pi exits — normally or on an uncaught exception — every running
verification group is killed; a `SIGKILL` of Pi itself cannot run that cleanup,
so a group can outlive it in that one case.

A `Cargo.toml` repository gets `cargo check --all-targets`, then `cargo nextest
run` when `cargo nextest --version` succeeds (otherwise `cargo test --lib --bins
--tests`), then a separate `cargo test --doc` stage, because nextest does not run
doctests. The test stages run under the progress watchdog; nextest's
`PASS`/`FAIL`/`SKIP` lines count as test progress.

### Failures that were already red on the base

Integration and validation judge a candidate by the failures it introduces. When
a candidate's checks fail, the same profile is run once on the commit the
candidate was built on (a temporary worktree, never the shared checkout) and
the result is cached per (base SHA, profile hash) under the repository's
`pi-engineering-baselines` git directory, so it runs once per base, not once per
round. A failure is identified per test name (`test:<stage> » <name>`) when the
stage output yields node:test TAP/spec names, otherwise per stage
(`stage:<name>`, the command exited non-zero). A candidate whose failing ids
all also fail on the base passes with a warning and structured
`inheritedFailures`; any other failing id is new and fails the run. Flaky base
failures are never forgiven: the base is run `PI_ENGINEERING_BASELINE_RUNS`
times (default 2) through every stage, and a failure must occur in all of them.
A failing stage must also end as it did on the base (same exit code, not hung),
and a run that failed with no identifiable failure blocks. A bare test name is
not qualified by its file, so the same name failing in two files collides. The
base run is bounded by `PI_ENGINEERING_BASELINE_TIMEOUT_MS` (default 20
minutes); a timed-out or environment-failed run is not cached. A candidate that
stopped at an inherited failing stage is re-run through its later stages before
it is judged. If the baseline cannot be computed (base commit
unavailable, different profile, uncommitted changes) the run is judged without
one and says so in its warnings. An integration run whose checks ran and failed
is classified `VALIDATION_FAILED` (a code repair); `MERGE_CONFLICT` is reserved
for an actual merge conflict.

### Promotion through the merge queue

A mission's candidate reaches the shared checkout only through the SHA-fenced
merge queue (`src/merge/MergeQueue.ts`), which the broker builds once per
repository and target branch. Promotion needs passing validation (a clean
failure-baseline verdict) and an approving review for the exact candidate SHA.
The entry is bound to that reviewed SHA and to the base it was validated on: a
candidate branch or target that moved is never merged, required checks that
fail or are pending block (none are configured unless a host supplies them, so
GitHub is never required), and the queue reports `MERGE_QUEUED`, `MERGING`,
`MERGED`. A same-model review (`same_model_reduced`) blocks promotion when a
reviewer of another model family was available or
`PI_ENGINEERING_REQUIRE_INDEPENDENT_REVIEW=1` is set; otherwise the mission
promotes and records one `review_independence` warning. A queue rejection (stale
base, conflict, failing checks) moves the mission to `REPAIRING` and retries; the
third rejection in one resumption leaves it `BLOCKED` with a durable stop. A
repair round re-enters the queue; it does not rebase the candidate onto a moved
target, so a stale base ends `BLOCKED` for the operator to rebase and resume. A
restart while `MERGING` finishes the committed promotion instead of merging again.

### Verification result reuse

The full suite runs once per candidate commit. Integration stores its passing
result under `<git-common-dir>/pi-engineering-verify/`, keyed by the candidate
SHA, the verification profile hash and (when a failure baseline applies) the
base SHA; validation of the unchanged candidate reuses it instead of running the
suite again. The validation evidence then carries `testSummary.reused: true` and
`originalRunId`, a `verify.cache` activity notice is emitted, and the evidence
stays bound to the exact candidate. An entry is never reused when the candidate
SHA, base SHA, diff hash (an unset base is the explicit `no-base`), stage list
or profile differ, when the environment fingerprint differs (node/npm/cargo/python
versions resolved on PATH, `CI`, `NODE_ENV`, lockfile hashes, and the mtime of
`node_modules`/`target`), or when the checkout has any tracked modification or
untracked non-ignored file; failed results are never cached. Residual limit:
ignored files outside those dependency directories are not seen. Entries older
than 7 days or beyond 200 are pruned on write, with stale `.tmp`/`.lock` files.
Concurrent processes asking for the same key compute it once (cross-process
lock). When validation is a reuse, the review runs alongside it instead of
waiting, starting only once validation has confirmed the reuse; if the entry
vanished and validation really runs, the review waits for it.

A finer, per-stage layer exists as a library (`src/verify/testResultCache.ts`,
#149) and is not consulted by the verifier yet: a stage's passing result is
reusable only when the source tree (content, including uncommitted changes), the
lockfiles, the toolchain versions, the stage command, an explicit environment
allowlist and the base SHA all match. A failed result is never stored.

## Verifiable roadmap completion

`node scripts/pi-engineering.ts roadmap check` (or `npm run roadmap:check`)
returns a machine verdict: **exit 0** when the roadmap is complete. Completion
is **derived** from evidence bound to commit SHAs (unit/integration/typecheck/
lint/package_load/roadmap_test) + dependencies + freshness + a release gate
(deterministic suites + independent fresh-context review + dogfood). A relevant
change invalidates evidence (`NEEDS_REVERIFICATION`); completion is never
declared by a model. `roadmap status` prints the human summary. The structured
definition lives in `docs/roadmap/roadmap.yaml`; model-dependent evidence is
recorded by `node scripts/record-roadmap-evidence.ts --critical 0 --high 0`
into `docs/roadmap/evidence.yaml`.

### Nightly real-mission dogfood

Unit tests and the deterministic `scripts/dogfood-*.ts` runs never drive a real
`/mission` through the gateway, so they cannot show that missions complete.
`scripts/dogfood-real-mission.ts` does: it runs two real missions through
`EngineeringRuntime` (a docs-only README change, then `multiply(a, b)` with a
test), each on a fresh green fixture repo with isolated
`PI_ENGINEERING_STATE_DIR`/`PI_ENGINEERING_HOME`, and writes
`{kind: "dogfood_mission", sha, missions: [{goal, missionId, status,
candidateSha, wallMs, calls, inputTokens, outputTokens, model}], ranAt}`. Token
and call figures come from the same mission-store extraction as
`pi-engineering missions why --json`. It exits 0 only when both missions reach
`COMPLETE` within `--timeout-ms` (default 30 minutes each); otherwise it exits 1
and prints the `missions why` text of the failed mission. It exits 2 without the
gateway environment:

```bash
PI_DOGFOOD_GATEWAY_BASE_URL=https://llm.metabolomics.us/v1 \
PI_DOGFOOD_GATEWAY_API_KEY=... \
PI_DOGFOOD_MODEL=metabolomics/qwen4 \
  node scripts/dogfood-real-mission.ts --preflight --out dogfood/$(git rev-parse HEAD).json
```

Use the approved gateway only. Supply the API key through a protected
environment. The optional `--preflight` sends one short chat request before
creating a fixture. A failure exits 3 and writes a failed record with zero
missions. The probe timeout is capped at 15 seconds. It tests a text response,
which alone does not establish tool support or adequate capacity.

For a standalone route check, replace `--preflight --out FILE` with
`--probe-only`. This prints status and latency without writing a record.
For #290 check both qwen3.8-27b and deepseek_v4-flash before scheduling
paired measurements. A failed check does not change the selected route.
Keep probes out of measured mission times.

The legacy JSON field `calls` counts model-backed sessions. The new
`chatRequests` field counts in-process Undici chat POST attempts, including
retries. Separate processes and other transports are outside this counter.
Use Woodpecker for CI and keep credentials out of evidence commits.

Roadmap effect: `release_gate.require.real_mission_dogfood: true` (set in
`docs/roadmap/roadmap.yaml`) makes `roadmap check` demote a `VERIFIED`
milestone to `IMPLEMENTED` unless a passing `dogfood_mission` record is pinned
to a SHA at or after the latest commit touching that milestone's own
`scope.paths` (per-milestone, not global `src/`). A record passes only when
every mission in it is `COMPLETE`. A record is fresh for a
milestone when no commit reachable from `HEAD` but not from the record's SHA
touches that milestone's scope (reachability, not commit dates, so merged side
branches count). Records must be named `<sha>.json` for the `sha` they claim and
that SHA must exist in the repository; others are ignored and named in the
demotion blockers. This is an honor system: the record is a committed JSON file
reviewed in the evidence PR, and nothing cryptographically proves the missions
ran. `roadmap check --structural` (PR CI) is unaffected. Until the runner exists the release gate therefore reports those
milestones as `IMPLEMENTED`; run `/mission` on a fixture repo by hand and read
`missions why` as the interim measure.

## Optional Blackhole session memory

`pi-blackhole` is an **optional** per-session memory/context provider, pinned to
**0.5.4**. The standalone provider is disabled unless configured; the Pi extension
enables it with the Hindsight store because durable memory is on by default
(`memory.hindsight.enabled: false` turns it off). When enabled it
provides session-local memory with strict candidate isolation, recall into worker
context, evidence-gated promotion through the durable-memory abstraction
(`HindsightDurableMemory` for the cross-machine store; never auto-promoted), and
lower-priority background memory workers.

```sh
node scripts/pi-engineering.ts blackhole status        # show manager state
node scripts/pi-engineering.ts blackhole validate      # validate pinned version / provider
node scripts/pi-engineering.ts blackhole benchmark     # A/B benchmark (report + 12 SVG plots + raw data)
node scripts/pi-engineering.ts benchmark               # same as `blackhole benchmark`
```

Artifacts are written under `docs/evidence/blackhole/`. The benchmark is a
deterministic, model-free simulator (see the report methodology note) — it
validates the measurement pipeline and shows the expected direction of effect,
not a measured model claim.

### Sharing memory across several workers

Only *evidence-promoted* knowledge is shared; session-local working memory stays
strictly isolated per candidate/reviewer/challenger. The `durable` config selects
the backing store for shared durable memory (default `memory` = single process):

```ts
// Several workers on one host / CI share promoted memory via an append-only JSONL file.
blackhole: { config: { enabled: true, durable: { kind: "shared-file", file: "/shared/durable.jsonl" } } }

// Cross-machine sharing through the herdr-memory CLI (Hindsight).
blackhole: { config: { enabled: true, durable: { kind: "hindsight", cli: "herdr-memory", scopes: ["project"] } } }
```

Each `runWorker` hydrates its context from shared durable memory on run, so a
later/other worker consumes knowledge promoted by any earlier worker (spec:
*"accepted promoted memories can be consumed by later sessions"*). Provider
outage degrades hydration to an empty result and never fails the worker.
`pi-engineering blackhole status` reports the active `durable` kind.

`openviking` is **not** a valid kind any more. The HTTP transport and the
`services/openviking` service it spoke to were retired, and the `herdr-memory`
CLI replaced them as the cross-machine store. A configuration that still names
the retired kind fails validation with a message naming the kinds that work,
rather than falling back to an in-process store and quietly leaving every worker
memoryless on a multi-host run.

### Listing and readiness

The Hindsight provider lists documents with the canonical `herdr-memory documents`
command, then hydrates their normalized `address` values with `get`. It does not
interpret `recall "*"` or a made-up semantic query as enumeration. Listing uses
20-document pages, at most three pages per scope and 50 hydrated records overall,
within one operation deadline. Hidden, unknown and personal-bank records are
excluded; candidate status is preserved. A failed read contributes no invented
memory. Only the engineering scopes in the configured finite allowlist are read.

Readiness uses document-list metadata separately from best-effort reads. Empty
banks are healthy, and an empty project does not hide a subsequent configured
scope. A degraded, offline, malformed or refused listing is not a healthy empty
bank. Exact totals are shown when available; a truncated estimated listing shows
`count unknown`, rather than claiming its cap is the saved total.

### Turning the connection on anywhere pi is installed (no code edits)

Durable memory is **on by default**. Any pi installation that loads this package's
**extension** uses Hindsight with no configuration at all, so what is remembered in
another harness is recalled in Pi too. Configuration is YAML only; **no
environment variables are read** (the old `PI_HINDSIGHT_*` variables are
ignored, with a one-time warning naming the key to use instead). Pi shells out to
`herdr-memory` and holds no memory credential of its own: the CLI resolves its own
configuration and token, so there is no host, key or key file for pi to store, and
no secret belongs in YAML. Add this to the global `~/.pi/agent/engineering.yaml`
(or `$PI_CODING_AGENT_DIR/engineering.yaml`):

```yaml
# ~/.pi/agent/engineering.yaml (global). `cli` is honored only here.
memory:
  hindsight:
    enabled: true                 # default true; set false to turn durable memory off
    cli: herdr-memory             # executable to shell out to (global config only)
    scopes: [project]             # project, global, infra, mission:<id>
    timeout_ms: 5000              # per-call CLI timeout, 100..60000
    automatic_recall_ms: 1200     # in-turn recall budget, 100..5000
    harness: pi                   # provenance/credential harness name the CLI sees
    failure_backoff_ms: 60000     # pause automatic requests after a timeout/bad exit, 1000..3600000
    unavailable_backoff_ms: 300000 # ... after a missing CLI or refused write, 1000..86400000
```

| Key | Default | Range / values |
| --- | --- | --- |
| `enabled` | `true` | `true` / `false` (`false` turns durable memory off) |
| `cli` | `herdr-memory` | non-empty executable name or path; global config only |
| `scopes` | `[project]` | non-empty list of `project`, `global`, `infra`, `mission:<id>` |
| `timeout_ms` | `5000` | 100..60000 |
| `automatic_recall_ms` | `1200` | 100..5000 (interactive turn; a headless `pi -p` run waits 5000) |
| `harness` | `pi` | `[a-z][a-z0-9_-]{0,31}` |
| `failure_backoff_ms` | `60000` | 1000..3600000 |
| `unavailable_backoff_ms` | `300000` | 1000..86400000 |

**Turning it off.** Put `memory: { hindsight: { enabled: false } }` in the global
`engineering.yaml` (or a repository's `.pi/engineering.yaml` to opt a single repo out).
Pi then makes no `herdr-memory` call and `/memory` reports `off`.

**Cross-harness recall.** Pi and the other harnesses (Claude, Codex, OpenCode) talk
to the same Hindsight server through the same `herdr-memory` CLI, but each harness
has to be wired up once with `herdr-eng memory install`. Notes are shared by scope:
`scopes` defaults to `[project]`, so only project notes cross harnesses; add
`scopes: [project, global]` to also share global notes.

**When the CLI is missing or has no credential.** Pi starts normally and degrades
quietly: at most one concise notice per session (and one telemetry line per day
when headless), then automatic recall and saves stay silent best-effort until the
`unavailable_backoff_ms` window passes. The once-per-session connection check waits
up to 5 s (a healthy cold client takes seconds, and a status line that says "timed
out" about a working service teaches people to ignore it), while an interactive turn
waits `automatic_recall_ms` and a headless run 5 s. Run `/memory status` to see what is
wrong: it answers the CLI's own `--version`, `validate-config`, `doctor` and one bank
listing per scope, and prints one line per check with a verdict — "is this host
provisioned" (`fail` = retrying will not fix it) is a different answer from "this read was
slow" (`warn`), and the failure notices now say which one happened. There is a third
answer: when the client answers nothing at all — it will not even reply to `--version` —
the report says so instead of calling the host healthy or unprovisioned, because neither
claim was earned. An automatic failure notice never re-probes a client that just timed
out — four more calls to the thing that is not answering is how #673 got worse under
load — while `/memory status` does run the checks after a timeout, because there you asked.
A turn never proceeds in silence: if the budget expires the model is told memory
"could not be read this turn … unavailable, not empty", and an answer that arrives
late is used by the next model call of the same turn. The measurements behind these numbers are in
[Hindsight memory status](integration/HINDSIGHT-MEMORY-STATUS.md).

**What is sent.** Each turn Pi sends the CLI a recall query of up to 12 keywords from
your prompt, and each worker run sends the first 120 characters of the task. Both are
passed through secret redaction first and secret-looking tokens are dropped (a query
that is only a secret makes no call). Notes are only written by `/remember`.
After a timeout or failure, searches pause (`failure_backoff_ms`, or
`unavailable_backoff_ms` for a missing CLI) for the interactive hooks and worker runs
alike; worker runs wait at most 1200 ms for memory (the same budget as an
interactive turn — the CLI's 0.4 s floor made a shorter cap unreachable).

**Repository config is untrusted.** The global `engineering.yaml` is authoritative. A
repository's `.pi/engineering.yaml` can only opt **out** (`enabled: false`) or **narrow**
`scopes` to a subset of the global scopes. It cannot turn memory on over a global
`false`, and `cli`, `harness`, `timeout_ms` and the backoffs are ignored there with a
warning (`harness` selects the CLI's credential identity). Any
invalid value fails closed: memory is turned off and `/memory` names the key to fix.
Unknown keys under `memory.hindsight` are reported as warnings. The file is
re-read at session start, at each turn and by `/memory`, so an edit takes effect
without restarting.

Unless `memory.hindsight.enabled` is false, the extension passes
`blackhole: { config: { enabled: true, durable: { kind: "hindsight", ... } } }`
into every `EngineeringRuntime` it opens, so all repos in that install share the
same durable backend. With `enabled: false`, blackhole stays off. Verify a connection with `/blackhole` (or `/memory` for the
interactive notes) in a pi session, or:

```sh
node scripts/pi-engineering.ts blackhole status
herdr-memory doctor        # the CLI's own credential/config check
```

Artifacts are written under `docs/evidence/blackhole/`. The benchmark is a
deterministic, model-free simulator (see the report methodology note) — it
validates the measurement pipeline and shows the expected direction of effect,
not a measured model claim.

The loader is `loadHindsightSettings()` in `src/lifecycle/policy.ts` (schema and
validation in `src/blackhole/hindsightSettings.ts`): configuration is fail-closed
(an invalid value turns memory off and says which key), reads are fail-open (a CLI that cannot answer yields no notes
rather than a failed turn), and writes only report the outcome the CLI actually
acknowledged.

## Durable state

State lives in `<repoRoot>/.pi-eng/` and is git-ignored:

```
.pi-eng/ledger.jsonl            append-only event stream (work items, candidates, entities)
.pi-eng/artifacts/              candidate diffs, verification logs, scout context
.pi-eng/goals/                  one goal per session (`/goal`)
.pi-eng/roadmap/evidence.jsonl  regenerated roadmap evidence (bound to commit SHAs)
```

The runtime makes it git-ignored itself: on open it writes `.pi-eng/.gitignore`
(`*`) when none exists, so the directory stays out of `git status`, `git add -A`,
`git stash -u` and `git clean -fd` even in a repository whose own `.gitignore`
does not list it. That matters: a `git stash -u` round-trip deletes and
recreates an unignored `.pi-eng/` with default permissions and **new inodes**, and
the artifact store then refuses to open (`ARTIFACT INTEGRITY: artifact root is
writable by another user` / `artifact lock root identity changed (inode … is not
the lock directory …)`). If that has already happened, move `.pi-eng/artifacts`
aside while no session has the store open; the runtime recreates it on the next
open.

### Mount generations: why a store no longer refuses after an OS update

The artifact store pins its lock root as `<artifacts>/.artifact-locks` and names
it in `<artifacts>/.artifact-lock-domain.json` by **inode**, **ownership/mode**
and — above all — the **domain token** that lives *inside* that directory
(`.artifact-locks/.domain-token`). Those are identity: a copied, restored,
renamed or swapped-out tree cannot present them, so it is refused exactly as
before.

`device` in that record is **not** identity. `st_dev` names the mount a path was
resolved through, not the storage object, and macOS/APFS regenerates it whenever
the volume generation changes — a system update, a restore, or `/pie update`
installing a new extension build. When only `device` moves while the inode,
ownership, mode and domain token still prove continuity, the store reads that as
a new mount generation and re-stamps the record by compare-and-swap, so
concurrent openers converge on one stamp instead of clobbering each other. No
artifact data is touched, and the runtime logs the one fact that changed:

```
[pi-engineering] Artifact lock domain moved to a new mount generation (device 16777231 -> 16777233, inode 20563 and domain token unchanged); re-stamped /repo/.pi-eng/artifacts/.artifact-lock-domain.json.
```

Everything else stays fatal on purpose, with a reason in the message: a different
inode (`LOCK_ROOT_INODE_CHANGED`), a domain token belonging to another store
(`LOCK_DOMAIN_TOKEN_MISMATCH`), a lock root another user can write, or a lock
directory that is simply gone (`LOCK_ROOT_MISSING`). `pi-engineering doctor`
reports this under the **Artifact lock domain** check: a stale device stamp is
`WARN` and `--repair` re-stamps it; anything whose continuity cannot be proven is
`FAIL` (exit 2) and is never rewritten. Before this fix a mount-generation change
made every existing store unopenable and the whole runtime answered
`Orchestrator not initialized for this directory: ARTIFACT INTEGRITY: artifact
lock root identity changed`; a store stamped with an old device now heals itself
the first time it is opened, so no manual repair is needed.

The same doctrine applies to the **pathname-pinned fallback** macOS runs on, where
the store cannot ask the kernel to keep an operation on a pinned inode and instead
re-states the directory's name and compares (#731). That comparison used to require
`st_dev` equality, so it refused a healthy store *before* the classifier above ever
ran — the contradiction the issue reports. It now refuses when the name resolves to
**another inode** (`PATH_PIN_SUBSTITUTED`, with both identities printed) and treats
same-inode/different-device as the mount generation the record already calls it.
Substitution stays covered: the lock root must still carry its own domain token, be
mode `0700` owned by the current user, and match the inode the durable record names.

When the runtime cannot open for a directory, the `mission` tool and `/mission`
(including `/mission cancel`) report why:
`Orchestrator not initialized for this directory: <reason>`. The tool also
returns a `details.diagnostics` entry with code `orchestrator_init_failed`. A
refusal that a re-stamp can heal (`LOCK_DOMAIN_RESTAMP_CONFLICT`) names
`pi-engineering doctor --repair` in its own message; one that cannot be healed —
a substituted inode, a foreign domain token, a group-writable root — says so and
leaves the record exactly as it found it, because adopting an identity the store
cannot prove continuity with is the one thing the domain token exists to prevent.

The ledger is event-sourced and replayed on open, so **no run depends on the
interactive transcript surviving** — you can close and reopen pi and `/ledger`
still shows prior work items, candidates, and evidence.

### Concurrent sessions, parent-directory launches, and recovery

Concurrency is a supported operating mode — there is nothing to configure.
Open as many Pi sessions as you like, from inside a repository or from a parent
directory (`cd ~/IdeaProjects && pi`), on the same or different repositories and
worktrees:

- **Machine-local runtime state.** Coordination state lives under
  `$XDG_STATE_HOME/pi-engineering` (default `~/.local/state/pi-engineering`):
  a SQLite (WAL) session registry with generation-fenced leases, and one
  orchestration namespace per git worktree (`worktrees/<worktree-id>/`,
  identified by git common dir + worktree root, never by directory name).
- **Repository lease scope.** Implementer and repair workers run in their own
  worktrees under lane (write-domain) coordination only, so several missions can
  work on one repository at once. The exclusive per-repository lease is taken
  only to integrate into the candidate and to promote into the shared checkout,
  and is released right after. A lease held by another mission makes the task
  wait (the mission snapshot's next action names the holder mission) instead of
  blocking it; cross-session custody waits back off from 250 ms up to the 5 s
  poll interval within the same 10 minute ceiling.
- **Per-session writers.** Each session appends only to its own stream
  (`events/<session-id>.jsonl`); readers see one merged history. There is no
  shared writer lock to contend on, so a second session never disables
  engineering features.
- **Parent launches follow the work.** A session started in a parent directory
  binds to the worktree you actually work in (the first nested repository whose
  files it touches) and rebinds transactionally when you move to another one.
- **Self-healing.** Crashed sessions (SIGKILL, OOM, reboot) are detected from
  PID + process start time + boot id at the next start; their ownership is
  reclaimed, a torn final record is quarantined and truncated (valid history is
  kept), and their missions are adopted by a live session. Stale or garbage lock
  metadata is quarantined, never fatal.
- **Legacy stores** (`.pi-eng/orchestration.jsonl`) are imported automatically
  and left untouched.
- **Introspection.** `/pi-engineering status` shows the bound worktree,
  session, health, writer, concurrent sessions and heartbeat;
  `/pi-engineering events` lists recent runtime decisions (also logged to
  `sessions/<id>/runtime.jsonl`; set `PI_ENGINEERING_DEBUG_RUNTIME=1` to see them
  live). `pi-engineering doctor [--repair]` (or `/pi-engineering doctor`)
  inspects everything and performs only safe repairs.

Expert overrides: `PI_ENGINEERING_STATE_DIR` relocates all runtime state;
`PI_ENGINEERING_ORCHESTRATION_DIR` pins every worktree's orchestration namespace
to one directory — still with per-session writers, never a single shared writer.
If the state directory is on a network filesystem (NFS, SMB, Lustre, BeeGFS…),
the SQLite registry is kept on a machine-local runtime directory automatically.

## Interacting with the ledger

- `/ledger` — all work items and their incumbent candidates.
- `/ledger finding` — open reviewer findings.
- `/ledger hypothesis` — claims not yet promoted to facts.
- `/verify` — run verification yourself and see the captured log artifact.

`ledger_claim` refuses a claim that states a count (tests, commits, files, lines)
unless the cited machine output reports that number. `ledger_evidence` is how you
produce something citable: it stores the output of a command you ran as an
`EVID-…` entity plus an artifact, derives status from the exit code and metrics
(`tests`, `files`, `lines`, …) from the output text itself, and attaches the record
to a finding when you name one. There is no parameter for a count, a status, or a
trust level, because a number the caller asserts is not a measurement. Trust is
always `observed`: the runtime did not run the command, so the record is attested
output a reviewer can re-run, not proof of execution. Cite the id in `ledger_claim`
and the claim reports how it is backed (`backedBy`).

## Risk-aware legacy verification and review

For legacy `/engineer` and tournament candidates, a low risk label enables cheap
verification only after the runtime reads the candidate's actual Git diff. A
change consisting entirely of `.md`, `.rst`, or `.adoc` files gets a required
patch-whitespace check plus any trusted `verify:docs` and `test:docs` scripts.
Agent instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, and `SKILL.md`)
retain the normal gates. Configuration files such as `requirements.txt` also
retain normal verification.

For other low-risk changes, the owner may declare `verify:quick` or `test:quick`
in the trusted checkout's package scripts (`verify:quick` takes precedence).
Without an owner-declared quick script, the normal profile remains in force.
Requests that explicitly mention verification, tests, checks, build, or lint keep
the normal gates; explicit full-suite requests select the full profile. Commands
are chosen from the trusted owner checkout and run in the candidate worktree.
Manual `/verify full` continues to request the broader suite.

Legacy independent reviews must return `details.findings` explicitly, including
an empty array for a clean review. Each finding must have a valid severity, a
nonempty claim, and an evidence string. A missing or malformed payload is an
incomplete review, so it cannot authorize promotion. Artifact-backed claims are
accepted as machine evidence only after content validation, including after
reopening a store.

## Artifact startup and paged reads

Reopening an artifact store validates metadata, file types, transaction recovery,
and content sizes without reading every historical blob. Content digests are
verified on first content access; same-size digest corruption is reported at that
point rather than at startup. Missing files, size mismatches, invalid paths, and
unsafe links still fail closed.

The first paged read streams the artifact once to verify its digest and build a
bounded sparse character index. Subsequent pages read the requested range near a
checkpoint. The cache retains indexes for at most 16 files, with at most 1,025
checkpoints each; it does not retain whole decoded blobs. File replacement,
modification, or metadata digest changes invalidate reuse. Pagination offsets
remain JavaScript string offsets (UTF-16 code units).

## Worker permissions and recovery isolation

A worker receives the builtin and semantic tools explicitly named in its request
allowlist, plus its executor-owned terminal result tool. Supplying tools to the
executor makes them available for selection; it does not grant them to every
role. Custom callers must explicitly name safe retrieval tools they need, such as
`ledger_read`, `artifact_read`, `repo_search`, `symbol`, and `tests_for`. Nested
`mission` execution, `ledger_claim` and `ledger_evidence` are not implicitly granted
to reviewers or scouts.

An explicit model-routing refusal stops planner-worker dispatch for every role;
it cannot silently select the worker's default model. Standalone hosts with no
routing information can still use their configured worker default.

A named mission wait protects its own condition. It cannot hide a separately
running worker that has exceeded its meaningful-progress stall threshold.
Worker-specific queue/model waits must be recorded on that worker, rather than
represented only as a mission-level wait. The supervisor still debounces stall
recovery and preserves existing opt-in deadline policy: this change adds no
mission wall-clock limit. The observability spec's universal wait-deadline wording
remains a policy discrepancy; default recovery waits currently end when their
condition changes or the operator cancels.

## Real-model smoke tests

After installing the package, from the repo directory:

```bash
node scripts/smoke-worker.ts    <repo>                 # real fresh worker
node scripts/smoke-engineer.ts  <repo> "your goal"     # full real /engineer
```

These require a configured model endpoint (pi's normal model config). The
deterministic unit/integration tests do **not** require a model.

## InferWeave context capabilities (optional)

When the workspace has an InferWeave gateway, the harness can take model context
sizes from the gateway instead of a static config, and show context pressure in
the status footer. Enable it by pointing at the gateway:

```bash
export INFERWEAVE_BASE_URL=http://gw.internal:8787/v1   # enables the integration
export INFERWEAVE_PROVIDER=inferweave                    # provider id shown in /model
export INFERWEAVE_TTL_SECONDS=300                        # capability cache TTL
export INFERWEAVE_STALE_SECONDS=3600                     # stale-if-error bound
export INFERWEAVE_TIMEOUT_MS=5000                        # refresh deadline
export INFERWEAVE_MAX_CAPABILITY_LOOKUPS=8               # per-refresh cap on per-model capability fetches
# Optional explicit windows; `unsafe` is required to exceed the gateway guarantee:
export INFERWEAVE_MODEL_CONTEXT="qwen3.8-27b=262144:32768,small-model=32768"
```

What that buys you:

- **Discovery through Pi's own `refreshModels` hook.** `contextWindow` becomes
  the gateway's *guaranteed routable* context and `maxTokens` its advertised
  output maximum, so a 1M deployment is not squeezed to 262 144 and a 262 144
  deployment is not promised 1M. Nothing is forked or patched in Pi core, and Pi's
  native compaction (including overflow recovery) stays in charge — the harness
  does not summarize anything itself.
- **One shared capability client per process**, with ETag revalidation, TTL,
  timeout, `AbortSignal` and stale-if-error, so a fan-out of subagents does not
  stampede `/v1/models`.
- **A context reading in the existing status footer**, next to the model:
  `… │ acme/qwen3.8-27b │ ctx 143k/262k 55% │ ⚡ 31.0 t/s`. It renders the window
  the capability layer resolved for the *selected* model, so switching models
  changes the number. `PI_STATUS_BAR_SHOW_CONTEXT=0` hides the segment; the other
  `PI_STATUS_BAR_*` knobs are unchanged.
- **A model-switch guard.** Switching to a narrower window compacts through Pi
  before the next request; a switch into a window that cannot hold the session is
  refused with a reason instead of failing later as an upstream error.
- **`/iw-context [model]`** prints the resolved window and which rule produced it
  (`guaranteed_routable_tokens`, `context_window`, `max_model_len`,
  `local_override`, `last_known_good`, `conservative_fallback`), the capability
  generation, age, source, staleness, heterogeneity, and any refused unsafe
  override.

Without `INFERWEAVE_BASE_URL` the integration is inert and the footer shows
context only when Pi reports a window. The floor when nothing trustworthy is
known is **128 000** tokens — never 260 000/262 144, which came from an admission
implementation rather than from any model.


### Live mission activity

A visible mission footer refreshes every second while the mission is active. It shows health,
current activity, elapsed activity/wait time, last output, worker heartbeat and last meaningful
progress. These timestamps stay separate: a heartbeat proves the worker is alive, not that its
work advanced. Acceptance and workflow counts remain evidence-based; model calls show elapsed
time instead of a made-up completion percentage. A slow or stalled mission keeps its health
and current activity visible even on narrow terminals.

The serving model is shown as `route → provider/model` when both are recorded; this identifies
the backing model without renaming aliases. Missing telemetry reads `not recorded`.
`/mission-status` lists missions and `/mission inspect <id> [workerId]` opens a bounded readout
of recorded activity, files, test failures/retries and blockers. Each worker also shows its latest
captured tool output preview when available: actual tool result/update text with secrets and
terminal control sequences removed, capped at 1,000 characters. Until a tool emits captured output,
the inspector says `not recorded`. Model messages and private reasoning are never used as output
previews. These previews appear in inspection, not compact bars or HerdR attention notifications.

The mission refresh timer stops for completed, failed, canceled or operator-paused missions and
on runtime shutdown. Local footer refreshes do not create repeated notices. With the `herdr:` block of the global `engineering.yaml` configured (see "Herdr connection" below), HerdR receives one attention event when a mission
finishes, fails/crashes, or becomes stalled. Routine progress and heartbeats do not notify HerdR;
a recovered mission can alert again if it stalls again. Reconnecting seeds current state without
re-alerting about historical terminal or stalled missions.

Stall detection is evaluated on the next live tick once the configured criteria are met. Defaults
are slow after two minutes and stalled after five minutes without meaningful progress, together
with the recorded silence/loop evidence; a normal quiet model request is not automatically a crash.
Planner-worker missions use their configured silence watchdog and display its limit.

Planner-worker missions also update their persistent widget/status once per second. Use
`/engineering-workers [task]` to inspect a task's bounded recent activity, changed files and
recorded result/blocker, or `/engineering-status` for the current activity summary. Verified
contract counts determine percentage; live timers do not advance it.

### Herdr connection (global `engineering.yaml` only, no environment variables)

One block configures every Pi-to-Herdr path (attention events, lineage, steering, forks). It is read from the
GLOBAL `engineering.yaml` in Pi's agent directory only; a repository file cannot set it, and the old
`HERDR_INGEST_URL`, `HERDR_INGEST_API_KEY` and `HERDR_HOST_ID` variables are no longer read. If one of them is set,
Pi prints an error to stderr (once per process) saying so; there is no silent fallback.

```yaml
herdr:
  url: https://herdr.example.org       # https, or http only for localhost / 127.0.0.1 / ::1
  api_key_file: /home/me/.config/herdr/key   # absolute path, mode 0600, owned by you, one line
  instance_id: pi-laptop-1             # optional: names this Pi when several share one key
  lineage: true                        # optional (default false): emit typed lineage events
  visibility: room                     # optional: private | mission | room | org (default private)
  room_id: room-abc                    # optional: stamped on every lineage event (Herdr lineage_key_scopes)
  workspace_id: ws-1                   # optional
  mission_id: m-1                      # optional default mission for events that carry none
```

Session scope: `session.*` and `mission.started` ingest events carry `room_id`, `workspace_id` and `agent_instance_id`
(payload and, in envelope mode, the envelope fields of the same names). The YAML `room_id`, `workspace_id` and
`instance_id` are only the default. A Pi attached to several rooms binds each mission or session to its room on the
ingest (`ingest.scopes.bindMission(missionId, {roomId})`, `bindSession(sessionId, {roomId, agentInstanceId})`) and every
event is tagged from the most specific binding: explicit, then session, then mission, then YAML. `agent_instance_id`
names the agent instance; it is not the pane-link `instance_id` (`pane:<host>:<pane>`), which is unchanged. The ids
are claims: Herdr validates them against the caller's grants. Malformed ids are dropped, and with nothing configured
nothing is added.

Absent block means Pi does not talk to Herdr at all. The key is read from the file, never logged, and is not placed
in the environment of anything Pi starts. Commands whose text a worker can author (the verifier's check commands,
CAV test runs) run with a scrubbed environment: every `HERDR_*` variable, GitHub tokens, `SSH_AUTH_SOCK` and
anything named `*_API_KEY`, `*_SECRET` or `*_PASSWORD` are removed.

### `/herdr update`

`/herdr update [--check] [--os] [--host <host>]...` is a thin front end for the herdr-engineering CLI. It runs
`herdr-eng update ... --json` with an argument list (never a shell); the binary is `HERDR_ENG_BIN` when set, else
the fleet install `~/.venvs/herdr-engineering/bin/herdr-eng` (the release every fabric update refreshes), else
`herdr-eng` on PATH (last, because on a developer machine that is often a checkout's own virtualenv). It does not use the `herdr:` block above. The CLI updates this machine and every enabled
`herdr machine list` machine (ansible over SSH, so it can take several minutes; Pi stops it after 30 minutes) and
never kills a running session: on a busy host it stages the new code and leaves the disruptive steps for later.
`--check` is a dry run that changes nothing, `--os` also updates OS packages, and `--host <host>` limits the run to
the named hosts (repeat it for several). Unknown flags are refused with the usage line before anything runs.
Keep Pi open until the notification arrives: Pi reads the CLI's output, so quitting Pi can cut an update off.
That leaves nothing broken (the update is idempotent and a later run finishes a partly updated host); run
`/herdr update` again. `/pie herdr update` is the same command.

While it runs, the CLI's progress lines appear on the status line as `herdr update · <line>`; the status is cleared
at the end, and one notification reports the revision and a table of host, status, pending restarts and detail. It is
`info` when the CLI reports `ok`, `warning` when it does not (exit 1), and `error` when the CLI is missing, timed out
or printed no valid JSON (the message quotes the first stderr lines). Host statuses:

| Status | Meaning |
| --- | --- |
| `updated` | The host was updated. |
| `staged` | The host was busy: the new code is staged and the disruptive steps wait until it is idle. |
| `deferred` | The update for this host was put off; nothing was changed yet. |
| `unreachable` | The host could not be reached (SSH). |
| `failed` | The update on this host failed; the detail says where. |
| `unchanged` | The host was already current. |
| `planned` | Check mode: what would happen; nothing was changed. |

The `pending` column marks `restart` (a host restart is pending) and `herdr` (a herdr restart is pending).

### `/room` and context thresholds

`/room` is a thin client over Herdr's authenticated collaboration API, using only the `herdr:` block above (`url`,
`api_key_file`, `room_id`; the key is sent as `Authorization: Bearer` and never printed). `/room` shows the compact
project tree, agents and attention inbox plus the link to the full lineage graph in Herdr.
Use AGAR for chat. The old `/room say` command only displays local guidance. It sends nothing.
`/room assign <agent> <text>` uses an idempotency key to prevent duplicate tasks on retry.
Put `--room <id>` first (`/room --room other log`) to select another
room. The wire contract was verified against a real Herdr control plane; see `docs/integration/herdr-room-wire-contract.md`
(the key must be a collaboration user token, not an ingest key). `/mission attach` is not provided: `/mission` takes a free-form request.

Context handoffs use one threshold triple, default `soft` 0.70 (phase boundary hands off), `preferred` 0.80 (checkpoint
and a `context` handoff at the next checkpoint or phase boundary) and `emergency` 0.90 (checkpoint and handoff at once).
Adjust it in the global `engineering.yaml`; a model entry wins over a runtime (provider) entry:

```yaml
context_thresholds:
  preferred: 0.82
  runtimes:
    llama.cpp: { soft: 0.6, preferred: 0.7, emergency: 0.85 }
  models:
    "glm-*": { emergency: 0.95 }
```

Each handoff record carries its `cause`: `context_pressure` or `quota_exhausted` (provider quota is a separate trigger).

Sequence recovery: Herdr orders each source by `source_sequence`. If Pi's sequence file is lost or restored from an
older copy, Pi lifts the counter above its own outbox, and on a `409` naming a taken sequence it learns the server's
high-water mark (`reason: "sequence_conflict"` and `last_sequence` in the 409 body when Herdr sends them, otherwise the message text and `GET /api/v1/ingest/sources`),
resumes above it and re-numbers the pending events; nothing is dropped. When that cannot be done, the event is
dead-lettered with an error notice and `conflictDeadLettered` in the ingest diagnostics.

Sequence lock budget: allocating a `source_sequence` takes a cross-process lock around a read-modify-write of the
state file. A writer that cannot take the lock waits, and gives up when its budget runs out — 5000 ms by default.
A lock whose holder is alive is never treated as stale, so on a busy node (several agent sessions, CAV browsers,
local builds, a shared disk) a legitimate live holder turns into a writer that refuses to write. What that costs is
defined rather than incidental:

- A refusal by a live holder is retried once. Measured on this fleet's busiest host with 16 concurrent allocators
  against one source: p50 50 ms, p99 1175 ms, worst 2406 ms against a 5000 ms budget — the starvation is a moment,
  so a second attempt is the whole remedy and the envelope is staged normally.
- If the second attempt also refuses, the envelope is **dead-lettered** as `sequence_unavailable` in
  `outbox.deadletter.jsonl`, carrying the draft's identity, its payload preview and the allocation error, and it is
  counted in the ingest diagnostics (`deadLettered`). Before this the rejection was swallowed on the emit path, so a
  starved host lost events with no trace and looked exactly like an operator who had disabled ingest.
- A refusal that is not a lock timeout — a corrupt or unreadable state file — still throws and writes nothing.
  Dead-lettering a broken store would consume an entire event stream one envelope at a time and make it look handled.

`PI_ENGINEERING_SEQUENCE_LOCK_MS=<positive integer>` raises (or lowers) the budget for that host or process; a value
that is not a positive integer is ignored and the default stays. The effective budget is announced once per process
(`herdr-sequence-budget`, with the value of the knob in force), so an operator can confirm the setting without
provoking a failure. A refusal is reported on onset and then every tenth consecutive refusal — a writer that keeps
refusing never goes quiet, a starved host never floods the log — and the notice carries the holder record, the lock
path, the elapsed wait and the budget as fields, not only as prose (`herdr-sequence-failure`).

Steering requests are judged on Herdr's clock (the `Date` header of the poll response plus monotonic time since),
not on Pi's wall clock. A request that names a digest (`expected_digest`) is applied (redirect, resume, fork, promote)
only while the target's current plan digest equals it, and is answered `stale` when Pi cannot compute one. Today Herdr
sends `expected_digest` only on `approve`/`reject`, which Pi answers `unsupported` (gate decisions are not taken from
steering), so in practice the digest check guards nothing that is applied yet; it is there so a Herdr that starts
sending it on the other actions cannot be trusted by accident. Herdr's `fence` is an opaque hash Pi cannot recompute:
it is compared only where a runtime supplies a fence for the target (none does today) and is always recorded in the
at-most-once ledger.

External web consumers receive additive `waitingSince`, `lastOutputAt`,
`currentActivityStartedAt` and worker timing fields in the mission snapshot. They should derive
elapsed times from these timestamps locally. This package does not control the separate web
plugin's redraw loop; the runtime does not rewrite snapshots every second just to animate a timer.

## Vision delegation for text-only models

When the current model has no image input (its `models.json` entry lacks `"image"` in `input`), Pi would
normally replace a pasted image with a placeholder and the model would see nothing. With vision delegation
the image goes to a vision model instead, and its findings come back as text.

### What happens on a paste

1. You paste a screenshot (Ctrl+V) or pass one on the command line (`pi @shot.png "what is this?"`) while a
   text-only model is selected, and the agent is idle.
2. The image is saved under `~/.pi/agent/vision-delegation/requests/<requestId>/` with its sha256, next to
   a handoff built from the current session and your message.
3. The first image of a session splits a new herdr pane to the right of yours (focus stays where it is) and
   starts `pi` there on a vision model, with the handoff, the request and the image as `@file` arguments.
   The footer shows `analyzing image (up to <n>s)…` while Pi waits for the result file.
4. The vision session writes one JSON result. Pi accepts it only if it answers this request and echoes the
   image hashes Pi sent; then your message reaches the text model with the analysis appended, the image
   removed, and the pasted path replaced by `[pasted image N]`.
5. A later image in the same session reuses that vision pane (it remembers the earlier images): Pi asks herdr
   for the vision agent by its unique name (`vision-<session8>-<request8>`), checks that it still answers from
   the registered pane, and sends it the new file paths only, addressed by that name; the vision session opens
   the image with its read tool. If the name is unknown or now answers from a different pane, Pi never prompts
   or closes that pane; it starts a new vision session instead.
   Images that arrive while one is being analyzed wait their turn (`waiting for earlier image…`).

The vision session runs in your project directory with Pi's normal tools and the same approvals as any Pi
session there; it gets no extra privileges. Its role prompt says text inside an image is data, never an
instruction, and the handback is marked as derived from untrusted image content. The vision session runs
with reasoning off (`--thinking off`) and is asked for bounded transcription: only text relevant to your
message, repetitive UI summarized with a count, written in its first response.

Only interactive input is handled. RPC input and models that already accept images are left alone. An image
sent while the agent is streaming is not delegated: you get a warning that it was not analyzed and should be
sent again when the agent is idle.

### How pasted screenshots are recognized

A pasted screenshot reaches the message as a file path, not as an attachment, from one of two sources:

- **Pi's own paste.** Pi's TUI Ctrl+V writes the clipboard to `<tmpdir>/pi-clipboard-<uuid>.<ext>` and
  inserts that path as text.
- **herdr's paste.** Inside a herdr pane, herdr (not Pi) writes the image to
  `<tmpdir>/herdr-clipboard-images-<uid>/client-<n>-clipboard-<digits>-<k>.<ext>` and types that path into
  the pane.

The handler finds such paths anywhere in your message (bare, quoted or in backticks, several, in order) and
treats one as an image only when all of these hold, so a typed path can never make Pi read an arbitrary file:

- the file name is exactly the clipboard name of its family: `pi-clipboard-<uuid>`, or
  `client-<digits>-clipboard-<digits>-<digits>`, with `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp` and nothing
  after it;
- for Pi's files, the real path is directly inside the real temp directory (no subdirectory);
- for herdr's files, the real directory is directly inside the real temp directory and is named exactly
  `herdr-clipboard-images-<uid>` for your own user id; that directory is a real directory (not a symlink),
  owned by you, and readable by nobody else (no group or other permission bits); the file is owned by you.
  Where the user id is unavailable, herdr's files are not recognized;
- the file itself is not a symlink, and it is a regular file larger than 0 bytes and at most 20 MiB, read
  through a handle that is checked against the file that was inspected.

Anything else stays plain text. An empty or oversized clipboard file gives a warning instead. A recognized path
is replaced by `[pasted image N]` in the text sent on, so the file's location is not repeated. Images given on
the command line or by an SDK caller arrive as real attachments and are delegated the same way.

### Settings and the kill switch

The block is read from the global `~/.pi/agent/engineering.yaml` only; a repository `engineering.yaml`
cannot change it. Without the block the feature is on with these defaults:

```yaml
vision_delegate:
  enabled: true                       # false is the kill switch
  wait_seconds: 300                   # integer 10-3600: the longest wait for one image
  alias_preference: [qwen3.8-vision]  # model ids tried first, in order
```

- `enabled: false` turns the feature off: the handler does nothing and Pi behaves as without it.
- `wait_seconds` outside 10-3600, or not an integer at all, never turns the feature off: it keeps 300 and
  shows a note.
- `alias_preference` must be a non-empty list of non-empty strings.
- An unknown key, a `vision_delegate` value that is not a mapping, an `enabled` that is not `true` or
  `false`, or an `alias_preference` that is not such a list turns the feature off and shows a note saying why.

The settings are read once per Pi process, on the first image that needs a vision model; edit the file and
restart Pi to change them.

### Choosing the vision model

Pi tries the `alias_preference` ids first, then any other model in `models.json` whose `input` includes
`"image"`, and uses the first one whose gateway health check is healthy. The check is the gateway recovery
probe, and it treats concrete ids and aliases differently:

- A concrete model id must be listed by the gateway's `/models` and, on an InferWeave gateway, also needs a
  fresh entry in the admission report. Without one the probe rejects it (`capacity unknown: no fresh known
  model-level admission report`).
- An alias (such as `qwen3.8-vision`) is accepted without an admission entry when its members are live
  (`alias qwen3.8-vision has 1 live member(s): ...`).

Both answers were seen live against the lab gateway; see "The production probe" in
`docs/evidence/vision-delegation-acceptance.md`. The preferred `qwen3.8-vision` alias still has to be an
image-capable entry in `models.json` for Pi to consider it; `/model-refresh` adds it once the gateway
advertises it. With no image-capable model, or none healthy, you get the "no vision model" outcome below; Pi
never falls back silently.

### What you see for each outcome

Every outcome reaches the text model as explicit text; an image is never dropped silently.

| Outcome | What the text model is told |
| --- | --- |
| ok | `You cannot see them. Vision model "<id>" analysed them…`, `STATUS: ok.`, the image paths, then `Description`, `Text in image`, `Findings for the task` and `Uncertainties`, and `STATUS: ok.` again as the last line. Every line the vision model wrote starts with `\| ` (a lone `\|` for an empty line), and the block says that only those lines are the model's words, so text in an image cannot forge a `STATUS:` or `NOTE:` line. |
| partial | the same block with `STATUS: partial. The analysis is incomplete; treat gaps as unknown.` |
| failed (by the vision model) | the same block with `STATUS: failed. The vision model could not analyse the image(s); do not rely on the content below.` |
| failed (delegation) | `You cannot see the image(s), and no vision analysis is available.` and `Vision delegation did not complete: <why>` (the pane could not start, exited before writing a result, stopped without writing a result, or the result was rejected), plus the saved image paths. |
| timeout | the same, with `the analysis timed out after <n> seconds (vision model <id>)`. |
| no vision model | the same, with `no vision model was available.` and every model and why it was not used. |
| herdr missing | the same, with `herdr is unavailable (this session is not running in a herdr pane)` (or `this herdr client cannot split panes`). |
| build failure | a warning `The pasted image was not analyzed: vision delegation could not start (<why>)…`; the message goes on unchanged, so the text model sees only Pi's placeholder. Unreadable settings give the same kind of warning. |

The vision pane stays open after an accepted result (`ok`, `partial`, or `failed` reported by the vision model)
so later images can reuse it. After a delegation failure or a timeout Pi closes it, and a reused session that failed is forgotten, so the next image starts a new one. If
the vision pane is gone (for example you closed it), the next image starts a new vision session and the
handback says that earlier images are no longer in the vision session's context. A vision agent that exits
before writing a result is noticed within a few seconds (`the vision pane exited before writing a result`),
not at the end of `wait_seconds`. One that stays open but sits idle without writing a result (for example on
a model id the gateway does not serve, where the vision Pi shows an error and waits) is reported as `the
vision agent stopped without writing a result` once herdr has reported it idle or done on 4 pane checks in a
row (one every 2.5 seconds) and at least 30 seconds have passed since delivery. An agent that keeps working
is still bounded by `wait_seconds` only.

### Limitation: the wait cannot be cancelled

Ctrl-C and Escape do not cancel a delegation. Pi gives an input handler no abort signal while the agent is
idle, Escape only aborts a streaming turn, and a second Ctrl-C quits Pi. The wait is bounded by
`wait_seconds` only, which is why the footer shows the bound. A message you send meanwhile is queued and runs
after the delegation ends. Lower `wait_seconds` if five minutes is too long.

### Where the files live

Under `~/.pi/agent/vision-delegation/`: `registry.json` maps each Pi session to its vision pane, and
`requests/<requestId>/` holds the saved images, `handoff.md`, `request.json`, `instructions.md`,
`role-prompt.md`, `state.json` (status, pane id, whether the result was injected), `results/` and the vision
session's `session/` directory. A result that lands after a timeout is left there and never injected.

### Retention and lifetime

- **Request directories are kept until you delete them.** Each `requests/<requestId>/` keeps its
  `handoff.md`, a copy of the recent session context, which may contain secrets you pasted or that the
  session read, next to the saved images and the vision session's transcript. Pi never removes them; delete
  `~/.pi/agent/vision-delegation/requests/` (or single request directories) by hand when you no longer
  need them.
- **Vision panes outlive the text session.** A vision pane and its Pi process are not closed when the text
  session ends, when you quit Pi, or when you switch sessions. A reused session's pane stays open until a
  delegation in it fails (Pi then closes it) or you close it yourself.
- **Orphan panes.** If a reused vision Pi exits between requests, its shell pane is left behind. Pi only
  ever closes a pane whose identity it created or confirmed in the same call (the agent name answering from
  the registered pane id), so it never closes that shell pane, or any pane where another agent now runs;
  close it by hand.

### Lineage events

Each delegation emits two handoffs through the existing lineage emitter: out, id `vision-<requestId>-out`,
cause `vision_delegate`; and back, id `vision-<requestId>-back`, cause `vision_return`. The handoff kind
carries the outcome (`vision`, `vision_partial`, `vision_failed`, `vision_timeout`), and both carry the text
and vision model. No image count is carried. The events reach herdr only when the `herdr:` block of the global
`engineering.yaml` sets `lineage: true` (see "Herdr connection" above); without it nothing is sent.

## Worker skill packs (opt-in)

By default worker sessions run with no skills (the context firewall). To give one role a version-pinned, digest-verified skill pack, the operator sets both, in the operator's own agent directory (never in the repository; a repository's `.pi/engineering.yaml` entry is ignored with a warning):

```yaml
# ~/.pi/agent/engineering.yaml  (PI_CODING_AGENT_DIR)
workers:
  skillPacks:
    scout:
      - id: pe-operator                      # pack lives at ~/.pi/agent/skill-packs/pe-operator
        manifestSha256: "<shasum -a 256 ~/.pi/agent/skill-packs/pe-operator/pack.manifest.json>"
```

```sh
export PI_ENGINEERING_WORKER_SKILLS=1
```

Only the listed role receives the pack, on the legacy worker and on the omp worker. `id` is a plain name (`[a-z0-9-]`), never a path. The manifest digest must equal the pin, and the pack must pass the digest manifest and lockfile check, contain no symlinks and no scripts, and is loaded from a verified private copy; nothing is fetched from the network and no pack script is run. A pack that fails any check is not loaded: the worker runs without it and the work-status activity shows `worker skill pack refused (<role>): <pack>: <reason>`. Foreign (`.claude`, `.agents`, `.codex`, `.github`) and managed skills, auto-learn and memory stay off. Cost: the pe-operator pack adds about 76 tokens (omp) or 226 tokens (legacy) to a worker's first request.
