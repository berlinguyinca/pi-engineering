# Worker time limits

Work is not bound by a fixed wall-clock window: "if it takes 8h, then it takes
8h." This applies to `/engineer`, `/execute` and planner/worker runs.

- **No default duration cap** on a task, worker, review or validation. Work is
  split by deliverables, never by a clock.
- **Hung-worker detection is activity-based.** A worker is treated as hung only
  after a full window with no activity at all: no tool start or finish, no model
  output, no checkpoint and no inference-wait signal. The default is one hour.
- **Waiting for inference capacity is never a stall.** Gateway holds and slot
  queues keep the watchdog alive.
- **Subprocess guards are inactivity-based.** A verification command is killed,
  with its children, only after 15 minutes without output.
- **Caps are opt-in.** Only you end healthy work early, with Esc.

`engineering.yaml` (global `~/.pi/agent/engineering.yaml` or the repository's
`.pi/engineering.yaml`):

```yaml
limits:
  worker_inactivity_ms: 3600000   # hung-worker window; default 1h, min 60000
```

| Environment variable | Meaning | Default |
|---|---|---|
| `PI_ENGINEERING_WORKER_INACTIVITY_MS` | Hung-worker window. Overrides `limits.worker_inactivity_ms`. | 1h |
| `PI_ENGINEERING_WORKER_TIMEOUT_MS` | Opt-in wall-clock limit per worker. | none |

`limits.max_task_wall_clock_ms` and `limits.max_mission_wall_clock_ms` applied to
missions only. They are still accepted so that existing files load, and do nothing.

A single tool call that is silent for longer than the window is treated as hung.
Raise `worker_inactivity_ms` for such workloads.
