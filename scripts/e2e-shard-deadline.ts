import { panic } from "better-result";
import * as v from "valibot";

import { E2E_SHARD_COUNT } from "../apps/web/e2e/shard-count";
import configuredBudgets from "./code-quality-task-budgets.json" with { type: "json" };
import { assertOfflineCheckPreload } from "./offline-check-startup";

const CLEANUP_MARGIN_SECONDS = 30;

/**
 * The measurements that hold for a shard: its own under the current split.
 * Until it has some, those of the lane it came from in the split measured
 * before, rather than an invented shorter watchdog.
 */
export const shardSamples = (shard: number) => {
  const { samples } = configuredBudgets.e2eProductionShards;
  const own = samples.filter(
    (sample) => sample.of === E2E_SHARD_COUNT && sample.shard === shard,
  );
  if (own.length > 0) {
    return own;
  }
  return samples.filter(
    (sample) =>
      sample.of !== E2E_SHARD_COUNT &&
      sample.shard === Math.ceil((shard * sample.of) / E2E_SHARD_COUNT),
  );
};

export const measuredShardBudget = (shard: number) => {
  const samples = shardSamples(shard)
    .map((sample) => sample.seconds)
    .toSorted((left, right) => left - right);
  const p50 = samples.at(Math.ceil(samples.length * 0.5) - 1);
  const p95 = samples.at(Math.ceil(samples.length * 0.95) - 1);
  const largest = samples.at(-1);
  if (p50 === undefined || p95 === undefined || largest === undefined) {
    return panic(`Shard ${shard} needs successful wall-time measurements`);
  }
  const seconds = Math.ceil(Math.max(p95 * 1.5, largest * 2));
  return {
    p50,
    p95,
    seconds,
    minutes: Math.ceil((seconds + CLEANUP_MARGIN_SECONDS) / 60),
  };
};

/** The longest deadline any of the first `shards` shards gets. */
export const longestShardBudgetMinutes = (shards: number) => {
  let longest = 0;
  for (let shard = 1; shard <= shards; shard += 1) {
    longest = Math.max(longest, measuredShardBudget(shard).minutes);
  }
  return longest;
};

export const shardBudgetViolation = (shard: number, elapsedSeconds: number) => {
  const budget = measuredShardBudget(shard);
  return elapsedSeconds > budget.seconds
    ? `Shard ${shard} took ${elapsedSeconds}s, exceeding its measured ${budget.seconds}s budget (p95 ${budget.p95}s); remeasure or rebalance the split`
    : undefined;
};

if (import.meta.main) {
  assertOfflineCheckPreload();

  const shard = v.parse(
    v.pipe(v.number(), v.integer(), v.minValue(1)),
    Number(process.argv.at(3)),
  );
  const mode = process.argv.at(2);
  if (mode !== "--minutes" && mode !== "--check") {
    panic(
      "Usage: e2e-shard-deadline.ts --minutes <shard> | --check <shard> <elapsed-seconds>",
    );
  }
  switch (mode) {
    case "--minutes":
      console.log(measuredShardBudget(shard).minutes);
      break;
    case "--check": {
      const elapsedSeconds = v.parse(
        v.pipe(v.number(), v.integer(), v.minValue(0)),
        Number(process.argv.at(4)),
      );
      const violation = shardBudgetViolation(shard, elapsedSeconds);
      if (violation !== undefined) {
        console.error(`::error::${violation}`);
        process.exit(1);
      }
      break;
    }
  }
}
