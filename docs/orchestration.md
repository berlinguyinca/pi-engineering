# Pi Engineering Orchestration

> **Missions are retired.** They can no longer be started, resumed, paused or cancelled; the runtime refuses every write
> to their history. Use `/engineer <goal>` or `/execute <request>`. This page describes how the engine worked, until it
> is deleted ([removal plan](specs/pi-engineering-missionless-fabric-20261028-v1/MISSION-REMOVAL-PLAN.md)).

The orchestration layer (spec: `docs/specs/pi-engineering-orchestration/`)
turns the interactive Pi Engineering session into an orchestration runtime. A
developer says:

> Implement Google authentication.

and the system automatically routes intent, creates a durable **mission**,
plans/executes workers, validates, launches a fresh independent reviewer,
enforces the **completion gate**, and only then reports completion — **without
requiring `/engineer` or `/review`**.

## Architecture

```text
Developer
   |
   v
Existing PI WEB (jmfederico/pi-web)   <- ControlPlane snapshot surfaces missions
   |
   v
Parent Pi Engineering Session
   |   (normal language, no slash command required)
   v
src/orchestration/Orchestrator
   |
   +-- IntentRouter        (Stage A semantic + Stage B deterministic policy)
   +-- MissionStore        (durable Mission/Task/Execution, event-sourced)
   +-- MissionScheduler    (DAG, write-domains, concurrency, retry, cancel)
   +-- ExecutionBroker     (agent / process / review / integration / validation)
   +-- CompletionGate      (deterministic completion verdict)
   |
   +-- realBackends -> existing EngineeringRuntime primitives
        (PiWorkerExecutor, CommandVerifier, GitRepo worktrees, reviewers)
```

## Core entities

- **Mission** — durable unit of engineering work. Holds `goal`, `constraints`,
  `acceptance_criteria[]`, `risk_profile`, `workflow_class`, `required_gates[]`,
  `task_ids[]`, `status`, and timestamps.
- **Task** — one node in the mission's dependency DAG. Holds `kind`, `role`,
  `depends_on[]`, `write_domains[]`, `isolation`, `failure_policy`,
  `max_attempts`, `steer_requests[]`.
- **Execution** — one concrete child/subagent/subprocess. Holds `backend`,
  `session_id`/`pid`, `worktree`, `model`, `exit_status`, `usage`, `logs`,
  `artifact_refs`.

## Intent & policy router

Two stages (spec 01):

1. **Stage A — semantic intent**: keyword/signature classification into
   `explain | research | investigate | implement | modify | refactor | fix |
   review | validate | release | security-review | migrate`, then a suggested
   `workflow_class`.
2. **Stage B — deterministic policy**: observes runtime facts (changed files,
   file classes, manifests, migrations, security paths) and **upgrades** the
   workflow class and required gates regardless of the semantic guess.

Declarative policies (spec 00 §6) in `src/execution/policies.ts`:

| Policy | Triggers on | Requires |
| ------ | ----------- | -------- |
| source mutation | any non-generated change | validation + independent_review |
| auth mutation | `**/auth/**`, `**/security/**`, sessions, oauth | + security_review |
| schema mutation | migrations, `*.sql`, schema | migration_validation |
| dependency mutation | package.json, lockfiles | dependency_validation |
| public API mutation | index/exports/d.ts | compatibility_review |

These invariants are enforced in **code** (the CompletionGate), not prompts: a
model cannot mark a failing mission complete.

## Lifecycle

Mission lifecycle (spec 00 §4):

```text
NEW -> CLASSIFYING -> PLANNING -> READY -> EXECUTING
   -> INTEGRATING -> VALIDATING -> REVIEWING -> REPAIRING(loop)
   -> FINAL_VALIDATION -> COMPLETE
```

Exceptional: `WAITING_FOR_USER | BLOCKED | CANCELING | CANCELED | FAILED`.
A mission that never started may be canceled directly (`NEW -> CANCELED`); the
transition is recorded like any other and takes the same lease guard.
Illegal transitions are rejected by `src/orchestration/state.ts`.

## Broker backends

`ExecutionBroker.execute(task)` returns an `ExecutionHandle` with
`result()`/`cancel()`/`steer()`. For a task with `isolation=worktree` and
`mutates_repo`, the broker allocates a dedicated **git worktree** (reusing
`GitRepo.createWorktree`/`removeWorktree`) and passes its path to the backend;
non-overlapping parallel mutators therefore edit isolated checkouts.

| Task kind  | Backend (real)                          |
| ---------- | --------------------------------------- |
| agent/research | fresh worker via `WorkerExecutor`  |
| review     | fresh independent reviewer worker       |
| validation/process | deterministic `CommandVerifier`  |
| integration | GitRepo controlled merge (integrator)  |

Real backends live in `src/orchestration/realBackends.ts`, adapting the
EXISTING runtime primitives; tests inject deterministic fakes.

## Scheduler

`MissionScheduler.runMission` executes runnable tasks (deps SUCCEEDED, no
write-domain conflict, concurrency capacity):

- non-overlapping write domains run **concurrently**;
- overlapping write domains **serialize**;
- transient failures **retry** (classified by `classifyFailure`);
- tasks/cancellations propagate; a user constraint steers/cancels affected work.

## Completion gate

A mission may transition to `COMPLETE` only if: all required gates are met,
no blocking findings remain, no task is running, and none failed. The gate is
deterministic application logic in `src/orchestration/completionGate.ts`.

## PI WEB integration

The existing external **PI WEB** (`jmfederico/pi-web`) is NOT rebuilt. The
`ControlPlane` snapshot (`src/platform/ControlPlane.ts`) exposes a normalized
JSON contract including `missions`, their `tasks` and `executions`, plus a
`health` rollup (mission counts). PI WEB consumes this as the operator surface;
Pi Engineering remains the orchestration authority.

## Extension surface

- There is no mission command any more. `/work` includes the old missions of this repository, and
  `pi-engineering missions list` and `missions why` read them from the command line.
- `EngineeringRuntime.missionStore` is the read-only programmatic access.

## Worktree isolation, harvest, and integration

For a task with `isolation=worktree` and `mutates_repo`, the broker allocates a
dedicated **git worktree** (reusing `GitRepo.createWorktree`/`removeWorktree`)
and tracks it per-mission. When the mission reaches its `integration` task, the
broker collects those worker worktrees as handoffs and the real integration
backend merges each branch into the current checkout sequentially (via
`GitRepo.mergeBranch`), runs integration checks, then releases the worktrees.
Merge conflicts surface as a `conflict` outcome that blocks completion.

**Harvest before teardown.** A worktree directory is removed when its execution
settles, and uncommitted edits die with it. Before teardown the broker commits
the worker's edits onto the task branch (`harvestWorktree`) and releases the
worktree with `keepBranch`, so integration has something to merge. Without this,
a mutating mission could report COMPLETE having changed the repository not at all.

Ordering is therefore `EXECUTING -> INTEGRATING -> VALIDATING -> REVIEWING ->
FINAL_VALIDATION`: integration runs **before** validation and review, so both
observe the merged result rather than an untouched tree. Integration is skipped
when no worktree holds unmerged work (a mission with no git provider edits the
checkout directly). Repair tasks follow the same path — they are worktree-isolated
and re-merged before the mandatory re-review.

Reviewer findings from the real backend are normalized from several shapes
(structured objects, plain strings, JSON strings) into `{severity, summary, …}`
records that the orchestrator persists and the completion gate blocks on.

## Storage

Mission/task/execution state is event-sourced into the worktree's orchestration
namespace under the machine-local state directory
(`~/.local/state/pi-engineering/worktrees/<worktree-id>/events/<session-id>.jsonl`,
one stream per session, read merged through `SessionEventStore`) and replayed on
open — execution state survives restart and is reconstructable/auditable from
events (not stored only in semantic memory). Use `EngineeringRuntime.orchestrationEvents()`
rather than reading a particular file. A legacy `.pi-eng/orchestration.jsonl` is
imported automatically and preserved.

## Commands

```bash
pi-engineering missions list
pi-engineering missions why <id>
```

## Cross-session status

An active PI session now owns a private Unix socket and descriptor under
`$XDG_RUNTIME_DIR/pi-engineering` (or a mode-0700 per-user directory under the
system temporary directory). Use the package CLI from another terminal or agent:

```bash
pi-engineering sessions list --json
pi-engineering sessions ping <instance-id> --json
pi-engineering sessions status <instance-id> --json
pi-engineering sessions note <instance-id> "Please report progress"
pi-engineering sessions watch --repo=/path/to/repository
```

`ping` is a fresh reply from the target process. `status` adds bounded mission
state from that repository's snapshot; process heartbeat and mission progress
have separate timestamps. `note` shows an informational UI notification and
does not inject text into the model or steer an in-flight tool. Instance IDs
are unique to a process, even when two processes resume the same PI session.
`list` queries at most eight instances at once; an unreachable descriptor is
reported rather than silently selecting another process. Existing PI
processes acquire this channel after restarting with the updated extension.

The protocol and trust boundary are defined in
[`docs/specs/session-control.md`](specs/session-control.md).

## Listing old missions

To see every unfinished mission on this machine, whichever repository or worktree
it belongs to, run `pi-engineering missions list` without `--store`. It only
reads, so it is safe while sessions are running. Add `--all` for finished
missions too, or `--json` for scripts. It exits 1 if a store could not be read.

`pi-engineering missions list --store <repo>/.pi-eng [--repo-id <id>] [--created-after <ISO>] [--all] [--json]` reads a
legacy `orchestration.jsonl`, and `missions why --store <repo>/.pi-eng <id>` explains one of its missions. If a runtime
has already imported that file, the command says so: later missions are not in it. Nothing here changes a mission.
