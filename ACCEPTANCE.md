# Acceptance contract - remote Docker build/test on Slurm (pi auto-routing)
Source: owner messages 2026-12-09 (herdr tab, "utilize the whiteale and futurama clusters ... schedule a slurm job ... build it, make a docker image and test it"; "automatically invoked if there is no local docker running or working"; "we can update all the other nodes with docker in the future and futurama is still under construction")
Owner: wohlgemuth
Target:
- repo berlinguyinca/pi-engineering, branch feat/remote-docker (skill pack, CLI, extension hook)
- repo metabolomics-us/woodpecker-slurm, branch feat/docker-run (`bin/wpci-docker-run`, shared rootless-daemon code)
- execution host: whiteale Slurm (ssh alias `woodpecker-ci`), partition `compute`, reservation `whiteale-ci-share`, today only kvm-node-3 has the rootless-Docker overlay (verified 2026-12-09 by probe job and clusters/whiteale-docker.env)
Reference to match: woodpecker-slurm `bin/wpci-docker-agent` (rootless daemon inside the Slurm cgroup, verified containment, cleanup via `rootlesskit rm`)

## Criteria
| # | Criterion | How it is verified | Status |
|---|---|---|---|
| W1 | `bin/wpci-docker-run [--cluster-file F] -- CMD...` starts the same per-job rootless daemon as wpci-docker-agent, proves cgroup containment, runs CMD with `DOCKER_HOST` set, exits with CMD's exit code, tears down the daemon and data dir on exit and on SIGTERM | unit tests (tests/test_docker_run.py) + real sbatch job on kvm-node-3: `docker build` of a tiny Dockerfile and `docker run` printing a known string; exit code of `false` propagates | open |
| W2 | wpci-docker-agent keeps behaving identically (daemon code shared, not duplicated) | existing tests/test_docker_agent.py pass unchanged; diff review | open |
| P1 | `pe-remote-docker run` from the Mac: packs HEAD + uncommitted changes as a git bundle, copies to BeeGFS, sbatch with explicit --cpus/--mem/--time, builds the image and runs the test command on the cluster | real run against a fixture repo with a Dockerfile whose test prints a known answer (`echo 42` style computed inside the container) and one with a failing test | verified 2026-12-09: real runs on whiteale kvm-node-3, jobs 13546/13551 (answer 42, exit 0, imageId sha256:9ca9...), 13565 (48), 13566 (failing test, exit 3) |
| P2 | Result is compact: JSON with job id, node, exit code, image id, durations, log path, plus the last N log lines; full log fetchable with `pe-remote-docker logs <id>` | output of P1 runs | verified: compact JSON {runId,jobId,cluster,node,state,exitCode,imageId,buildSeconds,testSeconds,logPath,outcome} + last 40 log lines printed; `logs <id>` wired (unit-tested parse; read path exercised by status/report) |
| P3 | Uncommitted changes are included | P1 fixture run with a dirty working tree whose change flips the known answer | verified: uncommitted factors.txt "6 8" flipped answer to ANSWER=48 in job 13565 (committed HEAD gave 42); unit test shows untracked + tracked edits in bundle, no stash/index/ref left behind |
| P4 | `cancel` / Ctrl-C scancels only its own job; `status` reports queue state | real cancel of a submitted job; squeue afterwards shows nothing of it | verified: `cancel` on queued job 13567 -> CANCELLED, squeue empty; SIGTERM to a foreground `run` scancelled only job 13568, CLI exit 143 |
| P5 | Node/cluster selection is configuration: clusters file lists whiteale (enabled) and futurama (disabled, under construction); a cluster with nodes carrying the configured Slurm feature (default `wpci-docker`, the feature woodpecker-slurm and fiehnlab-slurm-cluster use) is targeted by `--constraint=<feature>`, otherwise the configured nodelist | unit tests on the selection function; dry-run output shows the sbatch line | verified by unit tests (selectNodes: feature docker -> --constraint, else nodelist; futurama disabled; error when neither) and dry-run sbatch line |
| P6 | Every sbatch line carries `--mem` (whiteale DefMemPerNode=UNLIMITED otherwise blocks forever) | unit test + dry run | verified: unit test + dry-run + real sbatch lines carry --mem=8G |
| P7 | Auto-invocation: when local Docker is absent or not working, a bash tool call that runs docker/docker compose/buildx gets guidance appended to its result pointing at `pe-remote-docker` (guide, never block); a prompt that mentions Docker builds/images/containers gets an advisory note while local Docker is unavailable | unit tests on the classifier and probe; live pi session on bigmac (Colima stopped): `docker build .` result carries the guidance | unit tests on classifier, probe (no docker binary on PATH only; docker never run on bigmac) and handlers with documented event shapes; live pi session on bigmac NOT run (would require running docker/pi session) |
| P8 | Skill pack `skill-packs/pe-remote-docker/` with SKILL.md and a manifest built by scripts/skillpack-manifest.ts, verifies with the pack verifier; main pi session can load the skill | verify script + skill listed in a live pi session | verifyPack ok + unit test; pi.skills in root package.json wires skills dir (pi-manifest.js reads pi.skills); live session listing NOT run |
| P9 | Per-repo config `.pi/remote-docker.yaml` (dockerfile, context, test command, resources) parsed and validated; defaults when absent (Dockerfile at root, no test command means build only) | unit tests | verified by unit tests (defaults, all keys, validation errors) |
| D1 | Compiles: pi-engineering `npm run typecheck` and `npm run lint`; woodpecker-slurm `bash scripts/check.sh` syntax part | exit 0 after last change | verified: npm run typecheck, npm run lint exit 0 after last change |
| D2 | All local tests pass: pi-engineering `npm test`; woodpecker-slurm `bash scripts/check.sh` | latest run after last change, 0 failures | npm test after last change: 8623 pass, 1 fail (test/unit/verifier.test.ts pytest case: bigmac python3 has no pytest module, environment only, unrelated to this change) |
| D3 | CI green on both PRs (pi-engineering Woodpecker ci.yaml; woodpecker-slurm its CI) | `gh pr checks` on last pushed commit | see PR checks |

## Invariants
- Never run Docker or Colima on bigmac; no local containers. Container work runs on the Slurm cluster.
- Guide, don't block: hooks attach guidance to results; they never refuse a tool call.
- No mocks, stubs or fakes in shipped code; end-to-end evidence uses the real cluster.
- Never guess interfaces: Slurm flags, pi event shapes and pi package manifest keys come from the installed sources.
- Rootless daemon stays inside the Slurm cgroup; never use a host Docker socket or systemd.
- Always pass --mem on whiteale. Do not touch other users' or other sessions' jobs; scancel only own job ids.
- Do not change the live runner clone on whiteale or its cluster env; testing uses a separate checkout on BeeGFS.
- Branch -> PR -> CI green; never commit to main, never force-push, never merge.
- Cleanup of worktrees/scratch via `herdr-eng cleanup`; nothing kept under /tmp.

## Out of scope
- Provisioning Docker on other whiteale nodes, futurama setup, changes to the Woodpecker CI pool.
- Pushing built images to a registry (images stay in the per-job daemon and are discarded).
