# Quick start

One page for daily use. Everything here is explained in full in [usage.md](usage.md).

## Install and check

```bash
pi install /absolute/path/to/pi-engineering-runtime
cd your-git-repository && pi
```

In the session, `/pie status` shows what is loaded and from where; `/pie` alone
lists every command.

## Pick a command

| You want to | Type |
| --- | --- |
| Have a change made, tested, reviewed and merged into your tree | `/engineer <goal>` |
| See a plan first, then run it | `/plan <goal>`, then `/execute` |
| Compare several independent solutions | `/tournament <goal>` |
| Get a fresh review of the current candidate | `/review` |
| Run the checks and keep the evidence | `/verify`, or `/verify full` |
| See work in progress and what was recorded | `/ledger` |
| See what fills the context | `/context` |
| Save or search a note | `/remember <text>`, `/memory <query>` |

Work happens in separate git worktrees. Your own tree changes only when a
verified candidate is promoted.

## Update

| You want to | Type |
| --- | --- |
| Check for a newer version | `/pie update --check` |
| Install it, keeping this conversation | `/pie update` |
| Load your edits to a pi-engineering checkout | `/pie reload` |
| Go back to the previous version | `/pie rollback` |

## When something is off

| You see | Do |
| --- | --- |
| `Tool "ledger_read" conflicts with …` | Two copies are loaded: [load just one](usage.md#loading-one-runtime-per-session) |
| A mission that should stop | [Interrupting and cancelling](usage.md#interrupting-and-cancelling-a-mission) |
| Your edit was refused in the main checkout | [Primary worktree guard](usage.md#primary-worktree-guard) |
| A repeated tool call was refused | [Tool-call guard](usage.md#tool-call-guard) |
| A slow start | [Session start time](usage.md#session-start-time) |

## Settings

Your settings are in `~/.pi/agent/engineering.yaml`, a repository's in
`.pi/engineering.yaml`. The defaults need no file.
