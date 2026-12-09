import { panic } from "better-result";

// The saved-state compatibility suite runs as several test files, each owning
// the fixtures of some earlier releases, so no one process replays every
// stored thread (`chat-saved-state-compat-suite.ts`). This module stays free
// of the suite's imports: the batch planner reads it.

/** How many test files the saved-state compatibility suite is split into. */
export const SAVED_STATE_COMPAT_SHARD_COUNT = 4;

/** The test file of shard `index`, relative to `apps/api`. */
const savedStateCompatShardPath = (index: number): string =>
  `src/handlers/chat/saved-state-compat-${String(index)}.integration.test.ts`;

/** Every shard's test file, relative to `apps/api`. */
export const SAVED_STATE_COMPAT_SHARD_PATHS: readonly string[] = Array.from(
  { length: SAVED_STATE_COMPAT_SHARD_COUNT },
  (_, index) => savedStateCompatShardPath(index),
);

/** The shard that also checks the fixture set as a whole, and writes a new
 *  fixture (`bun run gen:chat-saved-state`). */
export const SAVED_STATE_FIXTURE_SET_SHARD = 0;

/** The test file that checks the fixture set as a whole. */
export const SAVED_STATE_FIXTURE_SET_PATH = savedStateCompatShardPath(
  SAVED_STATE_FIXTURE_SET_SHARD,
);

const COMMIT_RE = /^[0-9a-f]{40}$/u;

/**
 * The shard that replays the fixture a release stored at `sourceCommit`.
 * The commit decides it, so adding a fixture never moves another one to a
 * different file.
 */
export const savedStateShardOf = (sourceCommit: string): number => {
  if (!COMMIT_RE.test(sourceCommit)) {
    panic(
      `A saved-state fixture names its full source commit: ${sourceCommit}`,
    );
  }
  return (
    Number.parseInt(sourceCommit.slice(0, 8), 16) %
    SAVED_STATE_COMPAT_SHARD_COUNT
  );
};
