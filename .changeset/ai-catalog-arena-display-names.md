---
"@stll/ai-catalog": minor
---

Text Arena source ids follow the leaderboard's `model_name` as published, a display name with an optional parenthesised effort (`Claude Opus 5 (High)`), and the ratings come from the 2026-11-22 leaderboard. `MODEL_BENCHMARK_SOURCES`, `MODEL_BENCHMARK_RATINGS` and `ModelBenchmarkSourceModelId` change their literal ids with it, so code that names a source id has to use the new spelling. A cache price of `0` in `ModelRateAmounts` is a published no-charge price, distinct from an absent one, which falls back to the input rate.
