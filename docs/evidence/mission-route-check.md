# Mission gateway observations, December 20, 2026

Run from the route-check branch based on 0b1c2113. Two fresh Qwen4
calculator fixtures reached COMPLETE through the approved gateway. These
measurements count the client requests seen by the instrumented process.
They show why a count of model-backed executions alone cannot measure
inference traffic.

| Goal | Sessions | Chat POSTs | Input tokens | Output tokens | Wall ms |
|---|---:|---:|---:|---:|---:|
| Document usage | 2 | 13 | 30454 | 1748 | 25335 |
| Implement multiplication and test it | 2 | 13 | 22930 | 1170 | 27414 |

The separate availability probe made one request per model with no retries.
Times below exclude process startup. They are a single observation.

| Requested model | HTTP | Elapsed ms |
|---|---:|---:|
| qwen3.8-27b | 404 | 72 |
| qwen3.8-flash-next | 404 | 70 |
| deepseek_v4-flash | 503 | 67 |
| deepseek_v4-flash-text | 503 | 69 |
| qwen4 | 200 | 723 |

Reproduce with the environment in [usage](../usage.md) and
`node scripts/dogfood-real-mission.ts --probe-only`. The preflight for the
unavailable qwen3.8-27b route also returned exit 3 and a zero-mission
failure record. No handoff versus compaction comparison or historical-model
completion can be inferred from this table. Retain the existing default
until #290 has its paired runs on the specified routes.
