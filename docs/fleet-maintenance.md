# Fleet runtime maintenance

HerdR Engineering coordinates fleet upgrades. Pi Engineering executes local,
typed maintenance operations in the live process. Installing files, displaying a
note, and accepting a command are distinct from completing an upgrade.

Missions no longer exist. For coordinators that still expect them, `status` always
reports an empty mission list, sessions still advertise
`mission.resumeAfterMaintenance` (Herdr's fleet rollout upgrades only sessions
that name it), and `resume` is refused with `mission_not_owned_by_session`.

## Inventory and provenance

`pi-engineering sessions list --json` returns live control descriptors and status.
The `runtime` field reports the actual loaded runtime commit and generation, the
stable Host commit captured at bootstrap, supported capabilities, and a pending
handover flag. An absent runtime field means maintenance cannot be verified.

On macOS the default socket directory is `/tmp/pi-engineering-<uid>`, independent
of GUI `TMPDIR`, to fit the Unix-domain socket path limit and support SSH discovery.
Default discovery also reads older per-user temporary/XDG directories, including
Darwin's `getconf DARWIN_USER_TEMP_DIR`. Discovery accepts only real same-user
0700 directories and 0600 descriptor files. An explicit `PI_ENGINEERING_CONTROL_DIR`
or client root remains an exact scope; an overlong explicit socket path still fails.

Client timeout and size bounds: each request waits up to 15 s by default (loaded
hosts answer `status` in 8-14 s); set `PI_ENGINEERING_SESSION_CONTROL_TIMEOUT_MS`
to change it. `sessions list` probes descriptors concurrently (8 at a time) and
reports a descriptor whose process is gone as `session_process_gone` without
touching its socket, so stale descriptors do not slow the list. Replies up to
8 MiB are accepted; larger ones fail with `response_too_large`.

## Structured commands

The same-user Unix socket supports the version-1 `maintenance` operation in
addition to `ping`, `status`, and informational `note`. The CLI sends JSON without
opening another Pi model session:

```sh
pi-engineering sessions maintenance INSTANCE_ID --request-json '{"operationId":"rollout-prepare-1","action":"prepare","expectedInstanceId":"INSTANCE_ID","timeoutMs":30000}'
```

Use an exact instance ID from discovery. Actions are `describe`, `prepare`,
`reload`, and `status`. `reload` additionally requires an exact
`expectedCommit` and may name an absolute staged `sourceRoot`. `status` polls a previously accepted operation ID.
Requests reject unknown fields, invalid identifiers, and mismatched targets.

The reply contains a maintenance receipt whose status is `running`, `succeeded`,
`failed`, or `skipped`. A running receipt proves acceptance only. Poll until a
terminal receipt exists, then independently verify the loaded code. The CLI prints JSON for failed receipts and returns exit code 1.

## Persistence and replay

Receipts are private files under `PI_ENGINEERING_STATE_DIR/maintenance`, or the
usual local state directory when no override is configured. A receipt is claimed
and synchronized before executing side effects. Reusing its operation ID with
different arguments fails. Completed operations are replayed without executing
again. Mutating commands for one conversation exclude each other across
controllers and runtime generations using the existing process-incarnation lock.

A process that dies before completing a receipt leaves an uncertain operation.
It is reported for reconciliation rather than repeated automatically. A new runtime instance may query the original receipt using
the same conversation and operation ID. Do not delete receipts to force retries.

## Prepare and activate

`prepare` succeeds as soon as the runtime is open: there is no background work to
drain. Activation verifies an immutable selected Git commit and a healthy
replacement generation before reporting success. A failed handover retains the
prior generation and does not consume that source commit as successfully reloaded.

A successful verified activation also queues a custom message into the actual Pi
conversation, identifying the loaded commit. It does not trigger another model
turn. A UI-only control `note` remains informational and is not a substitute for
this conversation update.

Runtime reload cannot replace the stable Host code. Sessions lacking the control
capabilities, or requiring a Host fix, need controlled extension/process bootstrap
with their exact conversation identity and preserved work. The fleet coordinator
reports this as `bootstrap_required`; it does not invent success or kill sessions.
