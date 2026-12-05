# B00 — Read-only harness baseline (actual results)

Package: `pi-harness-reliability-bootstrap` v1.2.0 · zip sha256 `b5c913937b5577bf32a5d039a11c0aef2854e8e6925f1681d0b119060b081abc`
Extracted: `docs/specs/harness-reliability-bootstrap-20261103/` (66 files, byte-identical to archive; nothing overwritten)
Window: 2026-11-03T20:19:47Z → 21:35Z (local 12:19–13:35 PDT) · executing model (measured, not assumed): `metabolomics/qwen3.8-flash_next` — `PI_PROVIDER=metabolomics`, `PI_MODEL=qwen3.8-flash_next`, session `01a1a311…jsonl` records `"model":"qwen3.8-flash_next"` on every turn; no model switch occurred
Log dir (untracked evidence, adjacent, immutable): `B00/logs/01..25` (40 files incl. junit XML + full-suite `.out`), `B00/authority/task-authority.txt`, outputs `B00/BASELINE.md`, `B00/B00.handoff.json`, `B00/B00.operator-approval.md` — 44 artifact files / 74 874 lines / 6.0 MB total

## Working tree & SHA (logs 01, 02, 08, 13)
| Item | Actual |
|---|---|
| Worktree | `worktrees/pi-b00-baseline-20261103` (detached, created by B00; no pre-existing worktree reused) |
| Observed HEAD | `0b86fc127578422d81551abcf1b20d5eab5f86bb` = local `main` (committed 2026-10-15) |
| `git status --short` | clean, exit 0 |
| `origin/main` | moved **three** times during the audit: `ecf6cb00` → `3d644848` (12:27) → `c2b75dc9` (14:04, "fix(models): let the probe decide which routes exist, not /v1/models" #561) — background update fetches; `06d0dbc3` **is** an ancestor of `origin/main`, so the main-line tip is a superset of the installed runtime |
| Installed extension | runtime `0.2.0` @ commit `06d0dbc3784f8237a7be313ef7a4de377ec1c9f4`; previous `0.1.16` @ `21703b5`; `pi list`: `pi-engineering@0.6.2` (skills package) |
| Shallow clone | yes — 8 shallow points; full history unavailable |
| Node / npm | `v26.3.0` / `11.16.0` |
| Source edits by B00 | none — `git diff` empty; only new untracked evidence files |

## Approved base SHA — resolved by operator approval (was blocking)
`src/bootstrap/` is absent at all four candidate revisions (expected — B01 creates it), but the package's audit grounding
(`01-ARCHITECTURE-AND-AUDIT.md`) names seams that do **not** exist at the observed HEAD yet exist at the installed/upstream
revisions (log 13): `src/incidents/{types,IncidentController,fingerprint}.ts`, `src/inference/retryTrace.ts`,
`src/orchestration/standaloneEntry.ts` → ABSENT at `0b86fc12`, PRESENT at `06d0dbc3`, `3d644848` and `c2b75dc9`.
File counts (`src/**/*.ts`): 426 at `0b86fc12` · 624 at `06d0dbc3` · 625 at `3d644848` / `c2b75dc9`. The package (generated
2026-11-03) is grounded in a Nov-3 revision; local `main` was 19 days stale, so `0b86fc12` would have made B02–B06, D, E, R,
T, H, V candidate paths miss their targets.
**Operator replied `approve` (recorded 2026-11-03T22:34:50Z); adopted base = `c2b75dc93885d246d712d656f72de1764cf198e0`**
(main-line tip observed at approval; `06d0dbc3` verified an ancestor of it, so it is a superset of the installed runtime).

## Commands actually run (logs 03, 04, 10, 12, 14, 19, 20, 21, 22, 23)
| Command | cwd | exit | Actual result |
|---|---|---|---|
| `git status --short` | worktree | 0 | clean |
| `git rev-parse HEAD` | worktree | 0 | `0b86fc127578422d81551abcf1b20d5eab5f86bb` |
| `npm run typecheck` | worktree @ `0b86fc12` | **0** | `typecheck:core` + `typecheck:scripts` both silent |
| `npm run typecheck` | worktree @ `06d0dbc3` | **0** | same (log 10) |
| `npm test` (full unit+integration) | worktree @ `0b86fc12` | **1** | 4021 ✔ / 651 ✖, wall ≈20 m 42 s (spec-reporter markers) |
| unit glob + `--test-reporter=junit` | same | 1 | 205 suites; suite attrs **1413 tests / 223 failures**; `<testcase>` nodes **3308 / 256** (logs 14, 24, 25) |
| unit glob, `TMPDIR` resolved | same | 1 | 205 suites; **223 → 8 failures** (log 25) |
| integration glob (per-file) | same | — | **NOT measured** — see non-hermetic finding |
| `git diff --name-only` / `git diff --check` / `git status --porcelain` | same | 0 / 0 / 0 | no tracked edits; only `?? docs/specs/harness-reliability-bootstrap-20261103/` (log 24) |

Test-command inventory (`package.json`, exact): `test` (unit+integration globs), `test:unit`, `test:integration`,
`test:mission-reliability`, `test:platform`, `test:roadmap`, `test:e2e` (`scripts/smoke-commands.ts` + `smoke-load.ts`),
`test:dogfood:lifecycle`, `dogfood:mission-recovery`, `bench:planner-worker`, `platform:e2e`, `platform:serve`,
`roadmap:check|structural|status`, `lint` = `biome check .`, `format`, `build` = `typecheck`. All test scripts share
`node --test --test-concurrency=4 --test-force-exit --import ./test/support/isolatedState.ts`. There is **no** `check` or
`test:heavy` script at this revision (`npm run check` → "Missing script"); `test/integration/{orchestration-dogfood,roadmap-dogfood,cav-dogfood}.test.ts`
are the suites that drive real model sessions inside the declared `npm test` glob (see non-hermetic finding).

### Baseline failure decomposition (unit glob, measured twice; log 25)
Counting conventions (both from the same junit XML): suite `tests` attributes → **1413 tests / 223 failures / 205 suites**;
`<testcase>` nodes incl. nested subtests → **3308 / 256-257**. 205 suites, 195-197 fully passing.
Re-running the identical glob with `TMPDIR` set to its resolved real path: **8 failures remain** (223 → 8, log 25) —
so **215 of 223 unit failures are a macOS environment artifact**: tests `mkdtemp(join(os.tmpdir(), …))` and on macOS
`os.tmpdir()` is always a symlink (`/var/folders/… → /private/var/…`, `/tmp → /private/tmp`), which the workspace-authority
resolver rejects as `WORKSPACE_SCOPE_MISMATCH … crosses a symlink boundary` — it rejects its own fixtures. Per-file deltas:
`workspace-manifest` 44→0, `workspace-manifest-corpus` 135→1, `workspace-manifest-real-prompts` 36→0; identical at
concurrency 1/4/8 (logs 20, 21) → not a parallelism artifact. Residual 8 (real baseline debt): `ExecutionBroker (spec 03)` ×2
(ENOENT fixture), `RuntimeRegistry` ×2, `LeaseManager` ×2 (strict-equal on liveness/PID-reuse), `GitRepo remote-ref` ×1
(ENOENT), `workspace authority corpus` #7 ×1 (log 23). Run variance: ±1 failing testcase, ±17 testcase total.

### Non-hermetic verification (blocking for B01+ command choice)
Inside `npm test` the suite spawned live Pi session activity (log 15): `Compaction tuned for gw/qwen3.8-27b: window 262144`,
`Compacted ~240,005 → ~45,016 tokens`, 11 gateway lines `Answer cut off mid-stream … retrying in 1s (attempt 1..7)`,
`OpenViking http://127.0.0.1:60798 …`, `Memory: key invalid or revoked`, and the marker `ORCHESTRATION DOGFOOD OK` in **both**
full-suite runs, with **21 935** (run 04) / **18 144** (run 12) role-dispatch lines such as
`thinking: off (mission role) · implementer`. So the declared verification command performs **automatic retries and real token
spend**, which the bootstrap forbids; the second run was stopped at 21:12Z (incomplete, excluded from the baseline). Hermetic alternative already used here: `npm run typecheck` + per-file `node --test … junit`.

## Role routes (config read + probe; logs 05, 05b, 06)
| Layer / role | pinned ref | base URL | probe |
|---|---|---|---|
| env (this process) `PI_PROVIDER`/`PI_MODEL` | `metabolomics/qwen3.8-flash_next` | `https://llm.metabolomics.us/v1` | in use this session |
| repo `.pi/engineering.yaml` — planner, implementer | `metabolomics/qwen3.8-flash_next-modality-text-quant-q4_k_xl` | `https://llm.metabolomics.us/v1` | **200**, id served |
| repo `.pi/engineering.yaml` — reviewer, verifier, spec_verifier, test_reviewer | `metabolomics/qwen3.8-27b-modality-vision-quant-q8_k_xl` | `https://llm.metabolomics.us/v1` | **200**, id served |
| global `~/.pi/agent/engineering.yaml` — all 7 roles | `development/qwen3.8-27b-modality-text-ctx-c128k-quant-q4_k_m`, `…flash_next-modality-vision-quant-mxfp4_fp8_gptq` | `http://100.104.39.6:8390/v1` | **curl exit 7 / ECONNREFUSED**, no served list |

`~/.pi/agent/models.json`: `metabolomics` declares 11 alias ids (`qwen3.8-flash_next`, `qwen3.8-27b-text`, …) — **none** of the
long quant-suffixed ids the repo pins, so repo pins resolve only through provider discovery against the live `/models` list
(`src/capability/discovery.ts`), which the probe confirms. `development` declares 5 ids; its endpoint is refused, so the whole
global layer is dead config. Unauthenticated `/models` probe returns **401**; the credentialed probe returned **200** — the
credential source is unknown (`auth.json` `providers: []`), recorded as an unknown. Per INV-003 a worker started against the
global layer trips `CONFIG_MODEL_UNAVAILABLE`; the repo layer + env keep roles resolvable today. No model was switched by B00.

## Existing functionality relevant to B01–B06 (logs 07b, 09, 16, 17, 18; installed rev `06d0dbc3`)
- **No** `src/bootstrap`, `TaskManifest`, `taskAuthorityHash`, `handoffHash`, `pathAllowlist`, `RetryTrace`-as-bootstrap, `ResultGate` anywhere → B01/B02/B05 targets are new work, not duplicates.
- `src/plannerWorker/contract.ts:59 scopeGlobError()` already rejects empty/whitespace/backslash/absolute/drive-letter/`..`/`.git` scope globs; `src/plan/taskDag.ts:58 scopesOverlap`, `tasksConflict`; `src/plannerWorker/review.ts:88 scopeViolations()`; `src/plannerWorker/executor.ts:742` checks it **after** the attempt commit → B03 partially pre-satisfied, and its target file is real.
- Path-escape hardening lives in `src/artifacts/ArtifactStore.ts` (`realpath`/`procFd` identity guards, lines 232, 264, 306, 479, 1473) — **not** in B02's declared target `src/platform/WorkGraph.ts`, which contains no path/allow/deny logic (only the word "path" in a comment at :385) → B02 candidate path looks wrong.
- `src/security/SecurityPolicy.ts:31 redactSecrets()`, `:57 allows(tool)` (tool-name allow/deny, no path scope).
- `src/orchestration/completionGate.ts:25 CompletionGate` already blocks on missing validation/review/security evidence and unresolved `blocking` findings (:70-87) — B06 is additive (diff scope + manifest limits + task authority are absent).
- `src/capability/router.ts` is the real RoleRouter (`:161 select()`, `:275` "overrides win over ranking", `:341 parseRef`). B04's declared `src/gateway/RoleRouter.ts` **does not exist**. `router.ts:241-242` reads `cfg.must_differ_from` then discards it (`void pinned`) — a live defect for B04/E01.
- Reuse seams named by the spec exist only at `06d0dbc3`+: `src/incidents/IncidentController.ts:37`, `fingerprint.ts:30`, `src/inference/retryTrace.ts:32 RetryTrace`, `:44 actedOn`, `:49 actingLayers`, `src/aps/recovery.ts:96 decideRecovery`, `src/aps/supervisor.ts:109`, `src/runtime/isolation/SessionEventStore.ts:117`.
- `src/lifecycle/classification.ts:187,262,412` uses `changedLines` for **risk scoring** (thresholds 12 files / 600 lines) — not a hard scope gate; B03's ≤2-file/≤100-line gate does not exist.
- `test/support/isolatedState.ts` exists and is loaded by every test process (sets `PI_ENGINEERING_STATE_DIR`/`_HOME` under `os.tmpdir()` — the source of the macOS artifact above).

## Blockers / contradictions / unknowns
1. **Base SHA unresolved at audit time** (above); `origin/main` moved three times during the audit; shallow clone; no `fetch --prune` or full-history repair run (read-only task). *Adjudicated by operator approval 2026-11-03T22:0xZ: base = main-line tip observed at approval, `c2b75dc93885d246d712d656f72de1764cf198e0`, which contains the installed revision.*
2. **Model route contradiction** (`development` dead vs `metabolomics` alive vs session env `PI_MODEL=development/…`); unanswered.
3. **Declared test command is non-hermetic** (live gateway retries, compaction, OpenViking) → violates "no automatic retries / one model"; hermetic command set needs operator approval.
4. **Two B0x candidate paths point at the wrong files** (B02 `WorkGraph.ts`, B04 `gateway/RoleRouter.ts`).
5. **Spec vs Pi model vocabulary mismatch**: spec demands "Qwen Flash / Qwen 27B"; the operator `engineering.yaml` resolves those to `development/*` refs that are absent from `models.json` (INV-003 trips). Qwen *is* available via `metabolomics/*`.
6. **"Run this task alone" is already false on this host**: 17 pi session files were written in the 60 min before 13:35 local
   (models `qwen3.8-flash_next`, `qwen3.8-27b-text`, `qwen3.8-27b-modality-vision-quant-q8_k_xl`), ≥4 concurrent
   `node --test` processes from other sessions (2–31 min elapsed), and this session's loaded `pi-engineering` extension, whose
   worktree guard blocked writes into the primary checkout — hence all B00 artifacts live in the isolated worktree.
7. **Budget + path-name note for the gate**: B00 `limits` = 2 production / 2 test files / ≤100 changed lines. The only declared document path is `docs/specs/harness-reliability-bootstrap/BASELINE.md` — note the manifest path carries **no `-20261103` suffix**, while the README mandates extraction into the dated directory, so this report sits at `docs/specs/harness-reliability-bootstrap-20261103/B00/BASELINE.md` (discrepancy recorded, not silently reconciled). B00 produced no source or test files; BASELINE.md is 116 lines and the handoff + 40 evidence logs exceed 100 added lines in total. Declared, not hidden; operator accepted at approval.
8. **Integration-glob per-file baseline unknown** (needs a hermetic re-run); full-suite aggregate 651 ✖ includes it.
9. Evidence-method correction: an initial per-file failure table was derived from stack-trace assertion sites and is superseded by junit per-file attribution (logs 14b, 19-23). Engineering-ledger/memory recording is **unavailable on this host** (`ledger_claim` → "ARTIFACT INTEGRITY: secure descriptor-relative artifact access requires Linux"), so B00 findings live only in the artifacts listed above.

## Next steps (B01 authorized by the approval above)
B01 declares `src/bootstrap/taskManifest.ts` + `test/unit/bootstrap-task-manifest.test.ts` — both **absent** at the approved
base `c2b75dc9` (verified: `git ls-tree` shows no `src/bootstrap`; no file in `src`/`test` mentions `allowPaths`, `denyPaths`,
`parentHandoffHash`, `expectedOutputs` or `taskAuthorityHash`; the existing `test/unit/bootstrap-package.test.ts` covers the
unrelated `src/context/bootstrapPackage.ts` context-pack builder) → new work, not a duplicate. Verification per
`tasks/02-B01.md`: `npm run typecheck; node --test --import ./test/support/isolatedState.ts test/unit/bootstrap-task-manifest.test.ts`
— hermetic. Adopted defaults under approval: hermetic verification set (B00-4), repo-layer model pins `metabolomics/*` kept
(B00-3), the 8 environment-independent unit failures accepted as pre-existing debt (B00-9), B02/B04 path re-pointing deferred
to those tasks (B00-5), `<testcase>`-node counting convention adopted (B00-10). B01 still ends at an **unapproved** checkpoint.
