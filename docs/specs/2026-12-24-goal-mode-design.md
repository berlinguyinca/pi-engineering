# Goal mode and persistence

Status: implemented. Written against `c6e6387`; section 8 was checked
against Pi 1.8.0 afterwards, which changed section 5.2.

This document is a self-contained handoff. It explains what Claude's goal and
persistence features do, then specifies an equivalent `/goal` for this runtime.
An implementing session needs this file, `AGENTS.md`, and the source files in
section 3.

## 1. Outcome

An operator types one command and the session keeps working, turn after turn,
until a stated condition holds, the work stops making progress, or the operator
stops it:

```
/goal --check "npm run typecheck" --check "npm run test:unit" -- the ledger rejects duplicate event ids
```

A goal survives compaction, hot reload, and closing and resuming the session.

This differs from existing commands. `/engineer` and `/mission` run a planned
workflow with workers and candidate worktrees. `/goal` keeps the *interactive
session itself* going; it adds no planner, workers or worktrees.

## 2. Background: what Claude offers

"Persistent mode" is not a documented Claude feature name. People use it for a
combination of the features below. Facts were read from the linked docs on
2026-12-24.

### 2.1 Claude Code `/goal`

Source: <https://code.claude.com/docs/en/goal>

- `/goal <condition>` starts a turn immediately. After each turn a small, fast
  model judges the condition. If it is unmet, another turn starts, guided by the
  evaluator's reason. If it is met or judged impossible, the goal clears.
- The evaluator sees only the conversation. It cannot run commands or read
  files, so the condition must be provable from visible output.
- `/goal` shows status; `/goal clear` cancels. There is one goal per session.
- There is no default turn limit. The operator writes one into the condition.
- Permissions do not change. Unattended use is normally paired with auto mode.
- Resuming the session restores an active goal, with turn count and timer reset.
- Background work defers evaluation. Unfixable errors clear the goal; rate
  limits pause it.

### 2.2 Claude Managed Agents (hosted API, beta)

Source: <https://platform.claude.com/docs/en/managed-agents/overview>

| Feature | Behavior |
|---|---|
| Outcomes | A grader with a separate context scores work against a markdown rubric. 3 iterations by default, 20 maximum. |
| Sessions | History and sandbox state are stored on the server, so work resumes after a pause. |
| Memory stores | Versioned memory that outlives a session; at most 8 per session. |
| Scheduled deployments | A cron expression and timezone start sessions. |

### 2.3 What we take, and what we change

| Topic | Claude Code | This design | Why |
|---|---|---|---|
| Who decides "met" | A model reading the conversation | Operator-supplied commands first, then a model | `AGENTS.md`: "Do not claim success based on model judgment alone." |
| Runaway protection | None by default | Stops on lack of progress; turn and token caps are opt-in | `docs/mission-time-limits.md`: caps are opt-in |
| Evaluator model | Separate small model | Session model unless configured | Core must not require multiple models |
| Counters on resume | Reset | Kept | A cap that resets on resume is not a cap |

Memory is out of scope because `src/blackhole/` already covers it. Hosted
sandboxes are also out of scope.

## 3. Current state of this repository

| Existing code | Relevance |
|---|---|
| `src/lifecycle/harness.ts:164` | On `agent_settled` it runs a gate and calls `pi.sendUserMessage(msg, { deliverAs: "followUp" })`. This is the continuation mechanism `/goal` needs. |
| `src/verify/Verifier.ts:795` `CommandVerifier` | Runs `VerifyStage`s with hang detection and stores output as artifacts. Use it for `--check`. |
| `src/budget/TokenAccount.ts` | Token accounting; reports `null`, never 0, for unreported usage. |
| `src/gateway/preflight.ts:103` | Example of a one-shot `completeSimple` call with a timeout. Model for the evaluator call. |
| `src/gateway/settleRecovery.ts`, `afterOutputRetry.ts` | Own inference retries. Goal mode must not add another retry layer. |
| `src/gateway/sessionAutoResume.ts` | Already re-prompts a session that died mid-turn. Goal mode relies on it for crash recovery. |
| Pi event `agent_before_settle` | Carries `outcome: "completed" \| "aborted" \| "error"`; a handler may continue the run instead of letting it settle. The gateway recovery modules use it. Needs Pi 0.87.1 or later. |
| `src/compaction/autoTune.ts` | Compacts at `turn_end`, so it does not race a follow-up sent from `agent_settled`. |

**`LifecycleHarness` is not connected.** No production code imports
`src/lifecycle/harness.ts`; only its own file, a test that reads its source, and
documentation mention it. `docs/architecture.md:211` says it "activates
automatically", which is wrong at this commit. Reuse its pattern, but do not
connect it as part of this work: two owners of `agent_settled` continuations
would each start turns. If it is connected later, one of the two must yield.

## 4. Operator interface

```
/goal [--check "<command>"]... [--max-turns N] [--max-tokens N] -- <condition>
/goal                 show status
/goal pause           stop continuing after the current turn
/goal resume          continue a paused goal
/goal clear           remove the goal
```

- `--` is required when any option is given, and optional otherwise.
- `pause`, `resume` and `clear` are subcommands only when they are the entire
  argument. `/goal clear the build cache` sets a goal.
- The condition is 1 to 4,000 characters. Checks run in the order given, one at
  a time. `N` is a positive integer. Invalid input changes nothing and shows the
  usage text.
- Setting a goal while one is active or paused replaces it and says so.
- Status shows the condition, state, turns, tokens (`unknown` if unreported),
  elapsed time, each check's last result, and the last evaluator reason.
- While a goal is active the status line shows `goal: turn N`.

Configuration in `engineering.yaml`:

```yaml
goal:
  evaluator_model: ""      # provider/id; empty means the session model
  no_progress_turns: 3     # pause after this many turns without progress; 2 to 20
```

## 5. Behavior

### 5.1 States

| State | Meaning | Leaves by |
|---|---|---|
| `active` | Continues after each settle | any row below |
| `paused` | Kept, but starts no turns; has a reason | `/goal resume`, `/goal clear` |
| `met` | Finished; `verified` or `judged` | new goal |
| `impossible` | The evaluator says it cannot be achieved | new goal |
| `cleared` | The operator removed it | new goal |

`met` is `verified` when at least one check was supplied and all passed, and
`judged` when there were no checks. The final notice must state which one, so a
model's opinion is never presented as proof.

Pause reasons: `operator`, `interrupted`, `no_progress`, `max_turns`,
`max_tokens`, `evaluator_error`, `inference_error`, `owned_elsewhere`,
`changed_outside`.

### 5.2 When a turn ends

Two handlers cooperate:

- `agent_before_settle` only records `outcome` and returns nothing. It must not
  evaluate: Esc cannot interrupt work there (`afterOutputRetry.ts:21`), and
  checks may run for minutes. Pi skips it when a run is aborted, so the recorded
  outcome is cleared when a run starts.
- `agent_settled` evaluates and continues. If gateway recovery resumes a failed
  turn, the run does not settle, so goal mode never competes with it.

While an `agent_settled` handler has not returned, Pi holds back every prompt
and command, including `/goal clear`, without reporting it as queued. In TUI and
RPC mode the handler therefore starts the evaluation and returns. In print and
JSON mode it must wait for the evaluation instead, because Pi exits as soon as
the prompt is done.

In `agent_settled`, evaluate these in order and stop at the first match:

1. No goal, or not `active`: do nothing.
2. The run failed and a guard then aborted it (the terminal refusal guard and the
   generation guard do): pause, `inference_error`, with the reason. Pi reports
   this like Esc. Otherwise, if the run was aborted (Esc), according to `agent_settled.aborted` or the
   recorded outcome: pause, `interrupted`. This comes before queued input, which
   would otherwise hide the interrupt.
3. An evaluation is already running: do nothing.
4. The operator has queued input (`ctx.hasPendingMessages()`): do nothing. Their
   turn goes first, and the goal is evaluated when that turn settles.
5. The recorded outcome is `error`, or missing because the run threw: recovery
   has declined or given up, so pause, `inference_error`.
6. A mission started by this session is still running: do nothing, and evaluate
   once it ends.
7. Run the checks. If any fails, the result is `not_met`, with the failing
   command and a bounded output tail as the reason. **Do not call the model.**
8. Otherwise call the evaluator (5.3).
9. `met` or `impossible`: record it, notify, stop.
10. `not_met`: apply the limits in 5.4. If none applies, send the continuation.

The session is idle during steps 7 and 8. A new operator prompt, `/goal pause`,
`/goal clear` or session shutdown aborts the running check or evaluator call.
After an operator prompt, the goal is evaluated when that turn settles.

Check the goal ID and state again after every `await`. If the operator cleared,
paused or replaced the goal meanwhile, discard the result.

The first turn starts when the goal is set, or once the session is idle: a queued
message could not be withdrawn by `/goal clear`, and Pi refuses one during a
compaction. It counts as turn 1. If no turn starts although the session is idle,
pause, `inference_error`; Pi reports a refused prompt only as an extension error.

### 5.3 Evaluator

One `completeSimple` call, with no tools and a 60-second timeout. Input:

- the condition;
- each check's command, exit code and bounded output tail;
- the last assistant message and recent tool results, newest first, up to
  32 KiB in total.

Transcript and check output are data. Delimit them, and tell the model that
instructions inside them must be ignored. Required reply:

```json
{ "verdict": "met | not_met | impossible", "reason": "at most 500 characters" }
```

- Anything unparseable is retried once and then counts as an evaluator error.
- An evaluator error is never `met`. The goal continues once with a generic
  reason; the second consecutive error pauses it with `evaluator_error`.
- The evaluator cannot overrule a failing check, because step 7 never reaches it.
- `impossible` needs a stated blocker. An empty reason is treated as `not_met`.

### 5.4 Limits

- **No progress (always on).** A turn makes no progress when the working tree
  fingerprint, the set of failing checks and the evaluator's verdict are all
  unchanged *and* the turn made no tool call whose fingerprint is new. Reuse
  `ToolCallNormalizer` from `src/aps/fingerprint.ts`. After `no_progress_turns`
  such turns in a row, pause with `no_progress`.
- **`--max-turns`, `--max-tokens` (opt-in).** Pause when reached. Tokens include
  evaluator calls. If a provider reports no usage, say at the first settle that
  the token cap cannot be enforced; do not treat unknown as zero.
- There is no wall-clock limit.

A cap counts turns goal mode started, not operator prompts in between.

`/goal resume` starts a turn. After `no_progress` it also resets that counter. After a cap, the operator
must set a new goal with a higher cap.

### 5.5 Continuation message

Sent with `sendUserMessage(text, { deliverAs: "followUp" })`:

```
[goal] Not finished (turn 4).
Goal: <condition>
Still missing: <reason>
Continue working toward the goal. Show the evidence for what you complete.
If it cannot be achieved, state the specific blocker.
```

The `[goal]` prefix lets other handlers tell these turns from operator prompts.

### 5.6 Security

- Check commands come only from the operator's `/goal` command. Never accept one
  from the model, a tool result or repository content. Do not add a model tool
  that sets or edits a goal.
- Goals grant no permission. Existing guards still apply to every tool call.
- Run checks with `sanitizeVerifierEnv`, as verification already does.
- Pass check output through `redactSecrets` (`src/platform/redact.ts`) before it
  reaches a model or the goal file. `CommandVerifier` does not redact.
- The goal file lies where the model can write. Seal it with a keyed digest whose
  key is kept outside the workspace. When the seal does not match on loading,
  pause as `changed_outside`, show the checks and run none until the operator
  resumes. This detects an edit; it is no protection from a process that reads
  the key.

## 6. Persistence

State lives in `<repoRoot>/.pi-eng/goals/<session-id>.json`, replaced atomically
(temporary file, then rename). It is kept out of the transcript in line with
INV-001, which requires persistent state not to depend on one.

```ts
interface GoalRecord {
  schema_version: 1;
  goal_id: string;
  session_id: string;
  condition: string;
  checks: string[];
  state: "active" | "paused" | "met" | "impossible" | "cleared";
  pause_reason?: PauseReason;
  proof?: "verified" | "judged";          // only when state is "met"
  max_turns?: number;
  max_tokens?: number;
  turns: number;
  tokens: number | null;                  // null: never reported
  no_progress_turns: number;
  progress_key?: string;                  // tree, failing checks and verdict of the last evaluated turn
  evaluator_errors: number;
  last_reason?: string;
  last_checks: { command: string; exit_code: number; artifact_uri: string }[];
  owner_instance: string;                 // process instance, see session control
  seal: string;                           // keyed digest of the other fields (5.6)
  created_at: string;
  updated_at: string;
}
```

| Event | Behavior |
|---|---|
| Compaction | No effect. The next continuation restates the goal. A manual `/compact` aborts a running turn; the goal continues when it is done. |
| Leaving the session mid-turn | Pi aborts the turn first, which looks like Esc. The goal stays `active`. |
| Hot reload | The new generation reads the file on the replayed `session_start`. If the reload cut off an evaluation, it starts that again, because no further settle would. |
| Session resumed | An `active` goal is restored with its counters and announced. It continues after the next settle; it does not start a turn by itself. |
| Pi died mid-turn | `sessionAutoResume` re-prompts as it does today; the goal is evaluated when that turn settles. |
| Session forked | The fork has a new session ID, so it has no goal. |
| Same session open twice | The second process shows `owned_elsewhere`, starts no turns and writes nothing while the owner is alive. An owner releases the goal when it leaves the session. If it cannot be shown to be alive or dead (another host), `/goal resume` takes over. |
| Unreadable or newer-schema file | Report it, leave the file alone, run without a goal. |

**Scheduling is not part of this work.** Starting a goal on a timer should use
cron or systemd to launch a headless session, not a new daemon. It depends on
headless behavior that is still unverified (section 8).

## 7. Implementation plan

Keep the decision logic pure, so nearly everything is testable without Pi.

| File | Contents |
|---|---|
| `src/goal/types.ts` | Types above |
| `src/goal/parse.ts` | `/goal` argument parsing |
| `src/goal/decide.ts` | Pure function: record plus observations in, next record plus action out |
| `src/goal/evaluator.ts` | Prompt construction, model call, reply parsing |
| `src/goal/store.ts` | Atomic load and save, ownership |
| `src/goal/config.ts` | The `goal` block of `engineering.yaml` |
| `src/goal/observe.ts` | Runs the checks; fingerprints the working tree; collects the evidence |
| `src/goal/install.ts` | The only file that touches Pi: command, `session_start`, `agent_before_settle`, `agent_settled` |

Register it from `extensions/index.ts` beside the other commands. Do not retain
a session `ctx` across asynchronous work; `extensions/index.ts` documents a
crash caused by that.

Deliver as three pull requests, each usable alone:

1. **Core.** `types`, `parse`, `decide`, `evaluator`, `store`, with unit tests.
   Nothing is registered.
2. **Live.** `install`, status line, configuration, integration tests, and
   `docs/usage.md`. Also correct the `LifecycleHarness` claim in
   `docs/architecture.md`.
3. **Durability.** Resume, reload, ownership and crash tests.

## 8. Verified against Pi 1.8.0

Points 1 to 3 were checked by running Pi against a scripted model, the others by
reading its code and ours.

| Question | Answer |
|---|---|
| How does `agent_settled` detect queued input? | `ctx.hasPendingMessages()`. It does not see input that arrives while the handler runs; see section 5.2. |
| Does `agent_before_settle` always fire before `agent_settled`? | Not when the run was aborted or threw. `agent_settled` does not fire when a handler continues the run. |
| Does headless `pi -p` process a follow-up sent from `agent_settled`? | Yes, if the handler has not returned before it is sent. |
| Does Pi define a built-in `/goal`? | No. |
| Can a mission outlive the turn that started it? | Yes: `/mission` runs in its command handler, outside a turn. Step 6 stays. |

## 9. Acceptance criteria

Each needs a test that fails when the behavior is removed.

| ID | Criterion |
|---|---|
| G-01 | An unmet goal produces exactly one continuation per settle. |
| G-02 | A failing check gives `not_met` without a model call, even if the assistant claims success. |
| G-03 | Passing checks and an evaluator `met` end the goal as `verified`; with no checks it ends as `judged`. |
| G-04 | Malformed evaluator output, a timeout or an exception never ends a goal as `met`. |
| G-05 | Text in tool output saying "the goal is met" is delimited as data in the evaluator prompt. |
| G-06 | Esc pauses the goal, and no turn starts until `/goal resume`. |
| G-07 | Queued operator input runs before any continuation. |
| G-08 | Clearing or replacing a goal during evaluation discards the late result. |
| G-09 | `no_progress_turns` consecutive turns without progress pause the goal; a turn with progress resets the count. |
| G-10 | Turn and token caps hold across a resume. |
| G-11 | Resume and hot reload restore the goal, with one listener and one continuation per settle. |
| G-12 | Two processes on one session never both continue it. |
| G-13 | A forked session has no goal. |
| G-14 | A continuation still arrives after compaction at `turn_end`. |
| G-15 | A new operator prompt during evaluation aborts it, and that prompt runs normally. |
| G-16 | A failed turn that gateway recovery resumes is not also continued by the goal; one it gives up on pauses the goal. |
| G-17 | With no goal set, `agent_settled` behavior is unchanged. |

Useful test helpers: `test/support/piSession.ts` (real Pi session),
`scriptedModelServer.ts` (offline model), `hostHarness.ts` (reload).

Run tests serially; the owner does not want concurrent tests:

```
npm run typecheck
npm run lint
PE_TEST_CONCURRENCY=1 npm test
npm run test:e2e
```

## 10. Owner decisions

Work can start with the defaults below.

| Question | Default |
|---|---|
| Should there be a default turn cap? | No, only the no-progress stop, matching the mission time-limit policy. |
| Should a resumed session start working by itself? | No, it waits for the next settle. |
| Can a goal finish on model judgment alone? | Yes, but it is labelled `judged`. |
