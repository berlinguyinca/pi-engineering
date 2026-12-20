# Dispatch a local batch

Use this command for independent, trusted local jobs. Group related edits under one task when reusing context matters. Supply one JSON array with 1 to 32 tasks. Each has a unique id, an owner label, a task string and optionally an intake object for the project gate. IDs and owners are lowercase letters or digits followed by up to 63 lowercase letters, digits, underscores or hyphens.

```json
[
  {"id":"docs","owner":"writer","task":"Update the guide"},
  {"id":"parser","owner":"reader","task":"Improve input validation"},
  {"id":"checks","owner":"tester","task":"Add regression coverage"}
]
```

From a trusted checkout run the following with a trusted worker executable accepting the task as its last argument. Use an end-of-options marker if your worker supports it.

```sh
node scripts/ledger-batch.ts start sprint1 tasks.json /absolute/path/to/worker --
node scripts/ledger-batch.ts status sprint1
```

The worker inherits your environment with injected Git configuration removed. Worktrees isolate file changes only. A worker can still access host resources. Never use this direct process adapter for untrusted tasks or unattended jobs. Keep credentials and sensitive material out of task text and arguments. Recognizable secrets in input are refused. Output streams are discarded. The worker should write its deliverables in its assigned checkout. SDK callers can pass the existing workerBackend to dispatchBatch.

One dispatch event records the pinned HEAD, coordinator identity and task owners before launching any workers. The batch ledger lives under the Git common directory in pi-batches/sprint1/ledger.jsonl. Each worker starts on its own batch/sprint1/task-id branch at the recorded commit. Uncommitted changes in the original checkout are excluded. Status reconstructs the dispatch and outcomes from the ledger and probes each worktree without invoking models. A successful exit leaves the task awaiting proof. Review and verify the work before explicit promotion. There is no automatic merge or retry.

On SIGINT or SIGTERM the CLI requests cancellation of direct workers. With abrupt coordinator loss, workers or descendants may still be writing. Check live processes before recovering any work. An unknown identity is inconclusive. The observer never reuses an ID or erases worktrees. Review retained worktrees, commit wanted changes on their branches, and remove clean trees through Git.

## Independent proof

For trusted local tasks, set PI_BATCH_PROOF to an operator-owned JSON acceptance library at dispatch. Use the same policy file for verification. The checks apply to each task in this batch. Split jobs with different acceptance criteria into separate batches. The ledger pins the library before workers start. Without a library a successful worker remains awaiting proof.

```json
{
  "model":"claude-opus-5-5",
  "retries":3,
  "checks":[
    {
      "id":"echo",
      "does":"Preserve the existing echo protocol",
      "done":"Both cases match the original byte for byte",
      "wrong":"Any change to stdout, stderr or exit status",
      "command":["/usr/bin/node","echo.cjs"],
      "inputs":["one","two"]
    }
  ]
}
```

```sh
PI_BATCH_PROOF=/trusted/echo.json node scripts/ledger-batch.ts start sprint2 tasks.json /absolute/worker --
node scripts/batch-proof.ts sprint2 parser /trusted/echo.json
node scripts/ledger-batch.ts status sprint2
```

Commit changes in the assigned worktree before verification. Use only trusted repositories and commands cleared to execute locally. The checks execute with local permissions and inherited environment after verifier and Git filtering. They are outside the nightly sandbox. Do not provide secrets. Use only evidence approved for Claude. Account for commands and inputs in the local ledger. Secret redaction of output is best effort.

Use an absolute executable with arguments. Omit inputs for a normal exit-zero acceptance test. Specify inputs only for a deterministic refactor where the original passes. The verifier creates fresh detached checkouts of the original commit and candidate, without local ignored dependencies. A check must arrange its own dependencies and emit stable paths for exact replay. Each input is passed on stdin without an added newline. Checks have a 60-second timeout and a 16 KiB output buffer per stream. Keep combined proof JSON within 100,000 characters.

A fresh tool-free Claude CLI session receives the specification, checks and captured evidence. Its first line must be PASS or FAIL followed by findings. The batch observer reports done only for a passing verdict on the current clean branch and commit. Infrastructure or format errors leave the result inconclusive. The observer lists all attempts under proofs. Three failed fixes after an initial failure on the same check or judge escalate by default. Start a separately reviewed batch for escalation. Nothing here promotes branches or replaces legacy mission completion policies.
