# Isolated Linux review worker

Run from a trusted installation with its locked dependencies and public inputs. Linux needs a user systemd manager with cgroup v2, Bubblewrap with unprivileged user namespaces, and Node 22.19+ at `/usr/bin/node`. The host reads the metabolomics provider from `~/.pi/agent/models.json`. Only a direct API key and the configured gateway at `https://llm.metabolomics.us/v1` are supported. No agent credentials are mounted.

```sh
node scripts/nightly-worker.ts REVIEWED 'Review README.md and end with REVIEWED' README.md
```

Only pass files and prompts cleared for inference. Arguments may be visible to local users. The runner copies the named regular files under the current directory, rejecting symlinks, hidden paths and totals over 16 MiB. It creates private temporary storage and a new sandbox per job. Changes disappear on exit. The returned proposal is untrusted plain text, bounded to the last 65536 characters. Do not execute it. The required final line checks the response format. A matching line alone does not prove the task succeeded.

The worker uses qwen4 and a private socket to a host broker. Only streaming text and function calls to the configured chat endpoint are accepted. The broker allows one active request, 24 attempts, 4 MiB per request and 120 seconds per response. Systemd limits the process group to 64 tasks, 1 GiB RAM, two CPUs and 15 minutes. Each writable scratch filesystem is capped at 128 MiB. System binaries and trusted package dependencies are readable. This shares the Linux kernel. Use a separate VM for hostile code or an untrusted dependency tree.

There is no unsandboxed fallback. This entry point is for isolated review proposals. Existing interactive sessions and scheduler backends retain their current execution modes. The nightly scheduler must invoke this entry point before unattended operation.

## Verification

```sh
node --test test/unit/headless-sandbox.test.ts test/integration/headless-sandbox.test.ts
npx playwright test test/e2e/nightly-worker.spec.ts
```

Run on a provisioned Linux worker. Check that the Bubblewrap test actually ran. It attempts writes to a private host file, the mounted provider config and the input directory, then verifies that only scratch writes succeeded. The live test generates an unpredictable value in an explicit file, runs Pi through the gateway and verifies the returned text independently. It requires gateway access.

On a Linux runner that rejects even an independent minimal Bubblewrap bind probe with EINVAL, the integration test requires the worker to fail at that same mount before the shell emits its start marker. This is a refusal test only. Verify successful isolation and the live gateway challenge on a capable host before deploying the worker.
