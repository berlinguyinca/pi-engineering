# Isolated Linux review worker

Run from a trusted installation with its locked dependencies and public inputs. Linux needs a user systemd manager with cgroup v2, Bubblewrap with unprivileged user namespaces, and Node 22.19+ at `/usr/bin/node`. The host reads the metabolomics provider from `~/.pi/agent/models.json`. Only a direct API key and the configured gateway at `https://llm.metabolomics.us/v1` are supported. No agent credentials are mounted.

```sh
node scripts/nightly-worker.ts REVIEWED 'Review README.md and end with REVIEWED' README.md
```

Only pass files and prompts cleared for inference. Arguments may be visible to local users. The runner copies the named regular files under the current directory, rejecting symlinks, hidden paths and totals over 16 MiB. It creates private temporary storage and a new sandbox per job. Changes disappear on exit. The returned proposal is untrusted plain text, bounded to the last 65536 characters. Do not execute it. The required final line checks the response format. A matching line alone does not prove the task succeeded.

The worker uses qwen4 and a private socket to a host broker. Only streaming text and function calls to the configured chat endpoint are accepted. The broker allows one active request, 24 attempts, 4 MiB per request and 120 seconds per response. Systemd limits the process group to 64 tasks, 1 GiB RAM, two CPUs and 15 minutes. Each writable scratch filesystem is capped at 128 MiB. System binaries and trusted package dependencies are readable. This shares the Linux kernel. Use a separate VM for hostile code or an untrusted dependency tree.

There is no unsandboxed fallback. This entry point is for isolated review proposals. Existing interactive sessions and scheduler backends retain their current execution modes. The nightly proposal scheduler invokes this entry point exclusively. Unattended implementation and automatic promotion remain disabled.

## Verification

```sh
node --test test/unit/headless-sandbox.test.ts test/integration/headless-sandbox.test.ts
npx playwright test test/e2e/nightly-worker.spec.ts
```

Run on a provisioned Linux worker. Check that the Bubblewrap test actually ran. It attempts writes to a private host file, the mounted provider config and the input directory, then verifies that only scratch writes succeeded. The live test generates an unpredictable value in an explicit file, runs Pi through the gateway and verifies the returned text independently. It requires gateway access.

On a Linux runner that rejects even an independent minimal Bubblewrap bind probe with EINVAL, the integration test requires the worker to fail at that same mount before the shell emits its start marker. This is a refusal test only. Verify successful isolation and the live gateway challenge on a capable host before deploying the worker.

## Nightly proposals and spare capacity

Keep an operator-owned configuration outside the target checkout, with explicit public inputs. Run `node /trusted/pi-engineering/scripts/nightly-proposals.ts /trusted/project-queue.json` from the project root for one isolated scheduling cycle. For scheduled use, the external scheduler should launch a cycle only when the project is idle and send SIGTERM on foreground demand. The standalone command cannot see queues in other processes. There is no direct process fallback. This proposal phase does not implement the AutoSpec research, implementation, judge or merge stages.

```json
{
  "secondsPerDay": 1800,
  "enabled": ["docs", "tests"],
  "items": [
    {"id":"guide-v1","category":"docs","prompt":"Propose a clearer installation example.","files":["README.md"]}
  ]
}
```

For in-process use, call `queue.idleCycle(repo, config)` on the same LedgerRunQueue as normal work each time the scheduler is idle. The cycle returns busy while requests are waiting, dispatched or started. Enqueueing or starting primary work aborts the proposal. Ordinary work does not wait for cleanup. A preempted item remains eligible.

Priority order is meta, docs, tests, audit, refactor. Within a category use configuration order. Each item needs a distinct stable ID. The Git common directory holds pi-idle/budget.json and private pi-idle/ID.proposal.txt files. Proposals are untrusted text for human review. Never execute their contents. Give a revised job a new ID. Failure parks an item for the current UTC day. Each run reserves up to 900 seconds from the daily time allowance under a process lock. A normal exit charges elapsed seconds rounded up, with a minimum of one. A crash forfeits the reservation. The allowance measures time, not tokens.

Test the queue with `node --test test/unit/idle-proposal.test.ts test/integration/idle-proposal.test.ts` and run `npx playwright test test/e2e/idle-proposal.spec.ts` on a provisioned host. The latter verifies a fresh input nonce through Pi and checks the original checkout after the proposal.

## Run record watchdog

The trusted AutoSpec controller can record a verified AGAR run start, including
a run with zero tasks. Run and room identifiers must be globally unique. Each
run has its own room. Identical redelivery returns the original event ID.
Use a dedicated ledger under an operator-owned private directory on one host.
Workers must have no write access to the ledger or parent directories.
Each operation replays the file. Archive it between seasons only after retaining
the audit and settling any possible redelivery.

```sh
node scripts/nightly-watchdog.ts observe "$LEDGER" "$RUN_ID" "$ROOM_ID"
node scripts/nightly-watchdog.ts check "$LEDGER"
```

Have an independent monitor check just after 01:15 America/Los_Angeles and
alert on any nonzero exit. The first occurrence of 01:15 applies when clocks
repeat. Pass YYYY-MM-DD after the ledger to inspect an earlier Pacific date.
The timestamp comes from local ledger ingestion. A delayed delivery is late
even if the job started earlier. A missing or early-only record at the deadline,
a duplicate, or a late observation exits 2. A pre-deadline wait exits 3.
Unreadable or malformed state is an error. Success confirms only an on-time
observation. The controller still owns run identity, judgments, merges,
rollback and the morning digest. The CLI installs no schedule or alerts.
