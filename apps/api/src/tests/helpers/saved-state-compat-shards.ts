// The saved-state compatibility suite continues every stored fixture twice
// through the full send path, so it runs as several test files: no one
// process holds every fixture, and each stays far inside the API test
// runner's per-process wall-clock budget as fixtures are added
// (`saved-state-compat-suite.ts`). This module stays free of the suite's
// imports: the batch planner reads it.

import { sha256Hex } from "@stll/sha256/bun";

/** How many test files continue the saved-state fixtures. */
export const SAVED_STATE_COMPAT_SHARD_COUNT = 6;

/** The test file of shard `index`, relative to `apps/api`. */
const savedStateCompatShardPath = (index: number): string =>
  `src/handlers/chat/saved-state-compat-${String(index)}.integration.test.ts`;

/** Every shard's test file, relative to `apps/api`. */
export const SAVED_STATE_COMPAT_SHARD_PATHS: readonly string[] = Array.from(
  { length: SAVED_STATE_COMPAT_SHARD_COUNT },
  (_, index) => savedStateCompatShardPath(index),
);

/**
 * The shard that continues the fixture titled `label`, from a hash of the
 * title alone, so adding a fixture never moves another to a different file.
 */
export const savedStateCompatShardOf = (label: string): number =>
  Number.parseInt(sha256Hex(label).slice(0, 8), 16) %
  SAVED_STATE_COMPAT_SHARD_COUNT;
