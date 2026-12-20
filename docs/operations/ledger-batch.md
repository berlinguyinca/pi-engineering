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
