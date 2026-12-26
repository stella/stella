import { settledWithin } from "@stll/test-kit";

import type { HarnessLiveSession } from "../src/harness/adapter";

/**
 * Settles once `live` runs `wanted` background tasks: now, or at a later
 * change. `watch` alone tells of later changes only, so a test that waits on
 * it for a count reached already waits for ever.
 */
export const backgroundTasksReach = async (
  live: Pick<HarnessLiveSession, "backgroundTasks" | "watch">,
  wanted: number,
) => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const settleAt = (count: number) => {
    if (count === wanted) {
      resolve(undefined);
    }
  };
  // Both before anything else runs, so no change falls between them.
  live.watch(settleAt);
  settleAt(live.backgroundTasks);
  await settledWithin(promise, {
    description: `${String(wanted)} background tasks`,
    timeoutMs: 10_000,
  });
};
