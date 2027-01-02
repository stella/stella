// CI reads this before installing dependencies.
// Each shard's share of the general suite, in percent of its tests. Playwright
// splits by number of tests in file order, but the first files are the slow
// ones and shard 1 also runs the API browser checks: equal shares kept it busy
// 4 to 5 minutes longer than shards 3 and 4. To remeasure, add up the durations
// in the e2e-production-shard-timings artifacts.
export const E2E_SHARD_WEIGHTS = [8, 20, 28, 22, 22] as const;
export const E2E_SHARD_COUNT = E2E_SHARD_WEIGHTS.length;
