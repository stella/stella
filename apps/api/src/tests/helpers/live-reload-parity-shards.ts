// The live view suite drives whole conversations through the production path
// for minutes, so it runs as several test files: each stays far inside the
// API test runner's per-process wall-clock budget as tests are added
// (`live-reload-parity-suite.ts`). Its properties run in a test file of
// their own. This module stays free of the suite's imports: the batch
// planner reads it.

import { sha256Hex } from "@stll/sha256/bun";

/** How many test files run the live view suite. */
const LIVE_RELOAD_PARITY_SHARD_COUNT = 5;

/** The test file of shard `index`, relative to `apps/api`. */
const liveReloadParityShardPath = (index: number): string =>
  `src/handlers/chat/live-reload-parity-${String(index)}.integration.test.ts`;

/** Every shard's test file, relative to `apps/api`. */
export const LIVE_RELOAD_PARITY_SHARD_PATHS: readonly string[] = Array.from(
  { length: LIVE_RELOAD_PARITY_SHARD_COUNT },
  (_, index) => liveReloadParityShardPath(index),
);

/**
 * The suite's whole-conversation properties, in a test file of their own so
 * the property runner and its guards find them; relative to `apps/api`.
 */
export const LIVE_RELOAD_PARITY_PROPERTIES_PATH =
  "src/handlers/chat/live-reload-parity-properties.integration.test.ts";

/** Every test file of the live view suite, relative to `apps/api`. */
export const LIVE_RELOAD_PARITY_TEST_PATHS: readonly string[] = [
  ...LIVE_RELOAD_PARITY_SHARD_PATHS,
  LIVE_RELOAD_PARITY_PROPERTIES_PATH,
];

/**
 * The shard that runs the test titled `title` (a table's title template),
 * from a hash of the title alone, so adding a test never moves another to a
 * different file.
 */
export const liveReloadParityShardOf = (title: string): number =>
  Number.parseInt(sha256Hex(title).slice(0, 8), 16) %
  LIVE_RELOAD_PARITY_SHARD_COUNT;
