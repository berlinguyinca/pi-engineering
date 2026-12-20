# Paired continuation study, 20 December 2026

Keep structured handoff as the default for these continuation tasks. Compaction remains useful when a handoff cannot preserve essential history. On six Qwen4 pairs, handoff answered 6/6 exactly using 7,228 tokens in 10.145 seconds. Compaction answered 4/6 exactly using 17,796 tokens in 27.846 seconds.

| Fixture | Handoff tokens | Compaction tokens | Handoff ms | Compaction ms |
| --- | ---: | ---: | ---: | ---: |
| Counter migration | 509 | 1,725 | 156 | 6,709 |
| Release tag | 711 | 2,123 | 2,971 | 7,510 |
| Routing | 727 | 2,157 | 143 | 3,380 |
| Corrected release | 1,565 | 3,606 | 196 | 2,640 |
| Job ledger | 2,035 | 3,871 | 5,450 | 3,495 |
| Routing override | 1,681 | 4,314 | 1,229 | 4,112 |

The summary step accounted for 14,084 tokens and 25.544 seconds. Compaction reduced continuation input from 6,759 to 3,609 tokens. That saving could matter more when many later requests reuse the summary. Compaction returned 347 instead of 348 and capitalized a case-sensitive worker ID. The experiment cannot attribute either error specifically to summarization.

Each pair shares a real initial plan. The clock and gateway totals start after that common step. One arm runs the Pi session handoff builder. The other uses the Pi SDK summary generator and includes that extra call. Both continue in a fresh context with the same question. The first arm alternates. Three fixtures have 140 lines of test output before a critical update beyond the handoff text limit. The initial plan may carry that information forward. Exact answers take priority. On a perfect tie the preferred arm must use fewer tokens and less total time. Otherwise the result is inconclusive.

These are context-transfer fixtures. They do not test full coding missions or repository recovery. One run per pair, caching and gateway load limit timing conclusions. The qwen3.8-27b route returned HTTP 404. Issue #290 still needs that model.

Use `node scripts/handoff-vs-compaction.ts --report` to check the saved decision offline. Run `node scripts/handoff-vs-compaction.ts --live qwen4` from a trusted checkout with the metabolomics provider configured to repeat the measurement. The default is qwen4. The JSON records the model alias, end time, raw answers, elapsed milliseconds and gateway token counts.
