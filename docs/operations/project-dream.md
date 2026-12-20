# Scheduled project memory

Run from a trusted project root with an existing commit. Create `.pi/dream.json` in the checkout you want to schedule.

```json
{"intervalMinutes":60,"files":["MEMORY.md","DREAM_LOG.md"]}
```

Use an external timer to invoke the trusted CLI with that project's Pi session directory. For example, this cron entry checks every 15 minutes. Replace all paths, including the Node executable, for the host.

```cron
*/15 * * * * cd /projects/example && /usr/bin/node /opt/pi-engineering/scripts/project-dream.ts /home/me/.pi/agent/sessions/--projects-example--
```

The checkout's timer defaults to hourly. Use `--now` after the directory argument for an immediate check. No service is installed automatically. Only schedule projects whose session owners have approved local processing. Run the tool outside the interactive session.

Ask Pi to finish work with selected notes on separate lines. Only assistant text in Pi JSONL sessions whose header cwd matches the canonical checkout is eligible. Use stable topics so corrections replace earlier claims.

```text
Decision[ci]: Use Woodpecker
State[release]: Waiting for smoke checks
Thread[rollout]: Confirm ownership before resume
Fact[tests]: Run npm run test:e2e for smoke
```

The four kinds cycle through the configured root files in that order. Use one to four distinct MEMORY or DREAM_LOG Markdown files with optional lowercase suffixes such as MEMORY-ci.md. The default is MEMORY.md. The newest timestamp wins per topic. A correction marker replaces stale values. Each managed block holds at most 100 notes. Keep human edits outside the generated block. Untagged prose, user messages and tool results are excluded. Review all notes as untrusted and check for sensitive content before sharing. Redaction is best effort.

The reader considers at most 128 JSONL files in descending filename order, stopping before the first file that would exceed 64 MiB total. Rotate oversized logs. A partial final record is deferred. Malformed complete records fail the pass. Use a dedicated directory per project.

The JSON result reports scheduled, unchanged, proposed or pending. A proposal is staged in a private detached Git worktree. The guard checks tracked, staged, untracked and ignored paths, reverts changes outside the allowlist and fails the pass if it finds any. Inspect with `git -C <worktree> diff --cached`. To keep the change, create a feature branch there and use the ordinary review process. Remove the reviewed worktree with Git once clean. A pending result means an earlier proposal still exists. Resolve it before running again. The timer never edits a proposal after handing it to the reviewer and never merges changes.
