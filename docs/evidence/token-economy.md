# Tool-output economy pilot

Predeclared rule for #808. Reject unless total reported tokens fall by at least 20%, every baseline success is retained, the success rate is at least baseline, and repeated reads do not increase. Even an apparent pass needs a larger independent replication before rollout. No production behavior changes here.

Use three public source tasks from commit 706314c8. Run each in a fresh Pi Agent on qwen4 against the same gateway. Count every assistant response including tool calls. A repeated document request counts even when denied. Time includes tool use and inference, excluding offline grading. Require actual tool use, the correct final answer, and independent approval of the answer. A separate Claude session sees randomized identifiers, the questions and answers only. It scores factual quality from 1 to 5 and judges each answer before the treatment mapping is restored. Identical inputs and exact outputs can still vary by run.

## Measured results

| Setting | Tokens | Passed | Re-reads | Time (ms) | Blind rating /5 | Decision |
|---|---:|---:|---:|---:|---:|---|
| Baseline | 7348 | 3/3 | 0 | 3951 | 4.67 | Reference |
| Strip and truncate | 8011 | 2/3 | 2 | 5164 | 4.67 | Reject |
| Keyword slice | 5268 | 2/3 | 2 | 1944 | 4.67 | Reject |
| Suppress repeated reads | 7305 | 3/3 | 0 | 2472 | 5 | Reject |
| Terse | 7308 | 3/3 | 0 | 4167 | 5 | Reject |
| Combined | 2135 | 3/3 | 0 | 1450 | 5 | Replicate before adoption |

The combined setting saved 70.9% on these cases. The other two lossy variants returned a formatted provider name where the contract required the literal value alone. Three cases cannot establish non-inferiority. No individual technique qualifies, and the combined setting remains experimental.

Run `node scripts/token-economy.ts --report` for offline recalculation from token-economy.json. Use `--live` from a full Git checkout with the approved Pi gateway configuration and Claude CLI to run new measurements. New traces land in .pi-eng/token-study under a fresh ID. The corpus uses only published sources. It contains short lookup and fallback questions with two source tools (read and full recovery), no private developer sessions, code edits or long-running missions. Keywords are fixed per case. Slicing keeps three lines on either side. Compression strips terminal escapes and line comments and limits initial output to 600 characters. Repeated read suppression leaves explicit full recovery available.

These sessions use Pi Agent directly and an exact-answer check plus blind Opus grading. This is a pilot, with narrower coverage than end-to-end mission proof. Timing is sensitive to warm caches and gateway load. Raw hidden reasoning and authentication material are excluded.

The judge ran as a separate CLI process with user settings and no tools. Treatment labels were withheld, although prose style may reveal the terse treatment. Each repeated full recovery is counted because the agent had to retrieve the document again. Timeouts and nonterminal replies now invalidate live measurements. The two missed exact checks in the saved pilot were completed answers with extra formatting.
