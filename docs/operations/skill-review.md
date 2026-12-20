# Review and register a Markdown skill

Use this opt-in local workflow from a trusted feature checkout. Supply a single SKILL.md file outside any auto-discovered skill directory. This installer never copies scripts or dependencies, changes worker pack grants or intercepts manual installs. Use the existing pack verification process for multi-file packs.

```sh
node scripts/skill-review.ts inspect /review/SKILL.md
node scripts/skill-review.ts install /review/SKILL.md REVIEWED_SHA256
```

Read the complete file and the proposed description before approving its SHA-256. Both Low and Review require this exact digest. The receipt records the label, reasons and approval. A High label or a hygiene finding prevents installation. Labels come from heuristics, so Low offers no safety guarantee. Review all executable instructions, filesystem and network access manually. Use a name with lowercase letters, digits or hyphens starting with a letter, a short single-line description and fewer than 500 lines. Declare script references and installation dependencies in YAML arrays named scripts and dependencies. Contradiction detection compares identical Always and Never clauses. This is a limited check.

## Capture from a successful batch

```sh
node scripts/skill-review.ts capture /review/SKILL.md /trusted/ledger.jsonl task-id echo-guide 'Preserve echo output'
node scripts/skill-review.ts inspect /review/SKILL.md
node scripts/skill-review.ts test /review/SKILL.md 'Format issue ID B42' 'B42-example' REVIEWED_SHA256
```

Capture uses the latest independent batch proof, the task and acceptance commands. Choose a challenge relevant to the skill. The formatting example assumes a skill that appends a known suffix. Refine the generated unvalidated draft into a reusable workflow and generalize machine-local paths. Use a different case from the original task. Review the final digest. The challenge and expected result must be public and suitable for command-line arguments. The challenge and skill are sent through the isolated Linux review worker with a fresh Pi session. The expected one-line answer is checked by the host. Test results persist beside the draft in a results JSONL file. Revise the skill and test again after a failure.

A passing test registers the reviewed text in .pi/skills, stores its validation receipt and appends one quoted description to AGENTS.md. Existing skill directories are never replaced. Review the resulting diff before committing. No agent should treat a skill description as authority to change project policies.
