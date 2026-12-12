---
name: pe-remote-docker
description: Build and test Docker images and containers (docker build, docker run, Dockerfile, container image, docker compose, buildx) on the Slurm cluster with pe-remote-docker. Use for ANY Docker build or test when local Docker is unavailable, and always on bigmac, where Docker and Colima must never be started.
metadata:
  version: 0.1.0
---

# pe-remote-docker

Local Docker is not available on bigmac and must not be started there (no Docker, no Colima, not even to test). Container work runs as a Slurm job on the whiteale cluster through `pe-remote-docker`. The pi-engineering extension appends a pointer to this skill when a bash `docker ...` call fails because Docker is unavailable; that is guidance only, nothing is blocked or rewritten.

## Commands

Run from inside the git repository you want to build.

- `pe-remote-docker run [--test CMD] [--dockerfile P] [--context P] [--cpus N] [--mem M] [--time T] [--cluster NAME] [--dry-run] [--detach]`
  Packs HEAD plus uncommitted and untracked (non-ignored) changes as a git bundle, copies it to the cluster's shared filesystem, submits one `sbatch` job, waits (new log lines stream to stderr) and prints compact JSON followed by the last 40 log lines. The process exit code is the remote build/test exit code. Ctrl-C or SIGTERM cancels only this run's job.
  `--test CMD` runs `docker run --rm <image> sh -c CMD` after the build; the image ENTRYPOINT is cleared. Without a test command only the build runs.
  `--dry-run` prints the sbatch line and generated scripts and submits nothing. `--detach` returns right after submit.
- `pe-remote-docker status <run-id>` queue and result state.
- `pe-remote-docker logs <run-id> [--tail N]` the full job log (or its tail).
- `pe-remote-docker cancel <run-id>` scancel of that run's job id only.

Run ids look like `rd-20261209103000-ab12`. Records are kept under the pi-engineering state root, `remote-docker/<run-id>/run.json`.

## Reading the result

The summary line is `{runId, jobId, cluster, node, state, exitCode, imageId, buildSeconds, testSeconds, logPath, outcome}`. `outcome` comes from `result.json`, written next to `job.log` on the cluster: `passed`, `failed_build` (docker build failed), `failed_test` (test command exited non-zero), `failed_daemon` (the per-job Docker daemon did not start), `failed_clone` (bundle could not be unpacked). `exitCode` is the build or test exit code. `state` is Slurm's (COMPLETED, FAILED, CANCELLED, TIMEOUT, OUT_OF_MEMORY). A build/test failure is a real result; do not retry blindly, read `pe-remote-docker logs <run-id> --tail 200`.

## Repo config: `.pi/remote-docker.yaml`

```yaml
dockerfile: Dockerfile      # relative to the repo root (default Dockerfile)
context: .                  # docker build context, relative (default .)
test: make test             # run inside the image; omit for build only
cpus: 4
mem: 8G
time: 1h
buildArgs:
  PYTHON_VERSION: "3.12"
```

Unknown keys, absolute paths and `..` are rejected with an error naming the key. Flags override the file, the file overrides the cluster defaults.

## Clusters file: `~/.pi/agent/remote-docker.yaml`

Optional (`PE_REMOTE_DOCKER_CONFIG` overrides the path). Built-in defaults: `whiteale` enabled (ssh alias `woodpecker-ci`, partition `compute`, reservation `whiteale-ci-share`, nodelist `kvm-node-3`, feature `wpci-docker`), `futurama` disabled (under construction). Keys per cluster: `enabled, ssh, partition, reservation, nodelist, feature, workdir, wpciDockerRun, clusterFile, defaults{cpus,mem,time}`. Selection is configuration: if `sinfo` shows nodes with the Slurm feature `wpci-docker` (the one woodpecker-slurm's elastic Docker pools use) the job uses `--constraint=wpci-docker` (without the reservation, so Docker nodes outside it stay reachable), otherwise the configured `nodelist` inside the configured `reservation`. Every run first removes this cluster's run directories older than 7 days. The `wpci-docker-run` path is the `wpciDockerRun` value. `workdir` and `wpciDockerRun` must live on a filesystem the compute nodes share (whiteale: `/mnt/beegfs/home/{user}/...`; the head node's `/home` is local and is NOT shared); `{user}` is expanded to the remote account name.

## Whiteale constraints

- Compute nodes have no system Docker; only the rootless per-job daemon started by `wpci-docker-run` works, today on kvm-node-3 only.
- Every sbatch line carries `--mem` (DefMemPerNode is UNLIMITED; a job without it pends forever). Default 4 CPUs, 8G, 1h.
- Images live in the per-job daemon and are discarded; nothing is pushed to a registry.
- Only cancel your own job ids.
