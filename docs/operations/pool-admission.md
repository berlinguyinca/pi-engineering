# Worker pool admission

A trusted controller can import `PoolAdmission` from `src/adapters/poolAdmission.ts`.
Give all controller processes on one host the same private, dedicated ledger file
per resource group. Keep workers out of this directory. Each operation replays
the log, including rejections and heartbeats. Back off after denial and avoid
high frequency polling.

1. Call `configure({pi, claude})` with verified capacity. Both default to zero.
   Reducing limits leaves existing leases running.
2. Verify the canonical worktree and call `register({taskId, role, worktree})`
   once. Implementations use Pi. Plans, specs, reviews and judgments use Claude.
3. Authenticate the external job identity before `claim(taskId, pool, jobId)`.
   Check `accepted` before dispatch. A retry with the same active identity
   recovers the original lease. Reconcile existing processes before launching.
4. Use `heartbeat(taskId, lease)` and investigate `overdue(windowMs)`.
   A missed heartbeat keeps the slot occupied. Confirm process termination
   before `finish(taskId, lease, "lost")`. A replacement needs a fresh identity.
   Three replacements are allowed. The fourth loss blocks the task.
5. Finish with `"failed"` to block or `"success"` to await independent proof.
   Inspect `list()` on restart. Stale leases cannot complete replacement work.

This library does not authenticate workers, coordinate separate hosts, launch
jobs or accept proof. Unattended operation requires the Herdr identity and
capacity bridge and AutoSpec pool integration.
