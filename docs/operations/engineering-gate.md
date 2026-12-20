# Repository policy and intake

Run `node scripts/engineering-gate.ts` at the repository root. Woodpecker's static workflow runs this check. Other repositories can invoke the installed script by absolute path. It prints CLEAR on success and WAIT with exit code 1 on failure. Diagnostics and the optional decision report go to stderr. A missing policy leaves the repository checks off.

Version the following optional settings in `.pi/architecture.yaml`. Choose limits appropriate to the project before enabling them.

```yaml
maxBytes: 262144
directories:
  src/styles: 8
forbidden:
  - "console.debug("
lint: true
lines: 80
requireIntake: true
minutes: 120
aggregate: 0.4
dimension: 0.6
positions:
  assumptions: Support Node 22 as agreed in DESIGN.md
```

File checks include tracked and nonignored untracked files. A directory limit counts descendants. The forbidden list contains literal substrings. The policy file itself is excluded. Only regular files are searched. Rule lint reads top-level AGENTS.md and CLAUDE.md when present.

## Submit a spec

Run `node scripts/engineering-gate.ts task.yaml`. The Ledger agent backend accepts the same structured spec in `payload.intake` with the repository root in `payload.cwd`. Set requireIntake to block implementer dispatch without a spec. The standalone command without a task checks repository rules only. The executor checks the repository before dispatch and checks the resulting worktree against the original policy before success. The ledger's start event stores the estimate, parts and decision map. Do not include secrets in specs.

```yaml
minutes: 150
parts:
  - {task: exercise the loader, minutes: 60}
  - {task: optimize and measure, minutes: 90}
goals: Reduce installed startup time
acceptance: npm test must exit zero and the cold benchmark must improve
boundaries: Keep direct checkout behavior unchanged
alternatives:
  - question: Should we persist a compile cache?
    answer: No, use native loading for new snapshots
    source: DESIGN.md
```

A missing dimension uses its repository standing position if one exists. Otherwise it scores 1. For lists the score is the fraction of unanswered questions. The aggregate is the mean across the five dimensions. Resolve the reported next question before proceeding, recording its source. The report is deterministic and does not infer answers from arbitrary prose. Oversized work needs at least two named parts, each within budget, together covering the estimate.

## AGENTS.md template

```markdown
# Why
Prioritize truthful evidence, clear decisions and maintainable changes.

## Standing positions
- Support Node 22 — the platform team owns the deployment baseline.
- Rejected a shared module cache — it carries state between sessions. Only the runtime owner can revisit this.

## Repeated mistakes
- Preserve the original checkout — two incidents overwrote concurrent edits.

## Checks
- Verify: `npm test` → zero failed tests and exit 0

## Index
See DESIGN.md and the rules under each module for details.
```

Record a first incident on the task. On the second occurrence add the short rule with a reason and link the two incidents. If a rule is ignored twice, add a failing regression test or a mechanical policy check, link it from the index and remove duplicated instructions. A verify entry documents the command. Completion still requires execution evidence.

Live planner and orchestration builders read .pi/intake.yaml from the allocated worktree when requireIntake is enabled. Supply a fresh file for each task. Isolated ledger runs record the report in an agent heartbeat after allocation. Forbidden-pattern checks fail closed for individual files larger than 16 MiB.
