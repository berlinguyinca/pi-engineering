# Token economy on editing tasks

For #808 I recommend **rejecting all five treatments for default use**.
The combined treatment saved 35.7% of reported tokens but required an
extra read. The predeclared rule requires at least 20% savings, retention
of every baseline success, and no increase in repeated reads. None met all
three conditions. No runtime setting changed.

| Editing trial | Tokens | Passed | Re-reads | Time (ms) | Blind rating /5 | Decision |
|---|---:|---:|---:|---:|---:|---|
| Baseline | 13084 | 3/3 | 0 | 7519 | 4.67 | Reference |
| Strip and truncate | 22014 | 2/3 | 3 | 13814 | 4.67 | Reject |
| Keyword slice | 9633 | 3/3 | 2 | 6700 | 4.67 | Reject |
| Suppress repeated reads | 13159 | 3/3 | 0 | 6814 | 4.67 | Reject |
| Terse | 13192 | 3/3 | 0 | 6826 | 5 | Reject |
| Combined | 8411 | 3/3 | 1 | 7267 | 5 | Reject |

These 18 fresh Qwen4 Pi Agent sessions complement the 18 lookup sessions
in [the first study](token-economy.md). All editing trials passed executable
tests on isolated copies of three published sources at 0b1c2113. Tasks
changed generated ID length, TTL fallback boundaries and the relationship
between lock timeouts. The edit tool accepts only a decimal replacement at
a pinned position. Each initial test had to fail before the agent started.
An early setup attempt targeted the function declaration instead of its call
and was discarded before collecting the full matrix.

Success requires reading, editing, testing, passing a fresh execution,
independent approval from the #803 judge and a correct summary. Each verdict
uses a fresh tool-free Opus session with the original, changed lines, test
and before/after outputs. One judge rejected the compression result for ID
generation because the evidence lacked explicit process exit metadata. The
record retains this rejection. A separate grader rated summaries in randomized
ID order without treatment labels, timings, judge verdicts or actual test outcomes.

A read or recovery following another read of the same version counts as a
re-read. An edit resets that count. Timing includes tools and inference but
excludes independent verification and grading. The small fixed sample and
variable gateway load preclude a general performance claim. The study covers
short questions and constrained edits, with no evidence about long missions.

## Reproduction

Use a full checkout with installed dependencies and Node 22.23 or newer
with native TypeScript support. Offline recalculation uses the published
[trace summaries and proof verdicts](token-execution.json).

```sh
node scripts/token-economy.ts --report
node scripts/token-execution.ts --report
```

For a new measurement, use the approved gateway and Claude CLI. Run
`node scripts/token-execution.ts --live` and set DIR to the printed private
directory. Resume interrupted collection with `--live "$DIR"` only for the
same study. Then run the following in order.

```sh
node scripts/token-execution.ts --grade "$DIR"
node scripts/token-execution.ts --score "$DIR"
```

Use only trusted study directories. Grading forwards public source and
execution evidence to Claude. Scoring writes results.json. Keep the recorded
study separate from later measurements.
