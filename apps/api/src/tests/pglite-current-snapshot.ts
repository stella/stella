import path from "node:path";

import { readPgliteTestSnapshotPath } from "@/api/tests/env";
import {
  acquireDirectSnapshot,
  SNAPSHOT_BUILDER,
} from "@/api/tests/pglite-direct-snapshot";

// The builder makes the snapshot, so it must never wait for one.
const isSnapshotBuilder =
  path.basename(Bun.main) === path.basename(SNAPSHOT_BUILDER);

/**
 * The cached snapshot this process boots its test databases from, or
 * `undefined` when a runner configured one or none can be used.
 *
 * Acquired while the test file loads, not in the setup hook that opens the
 * database: a first build, or the wait for another process's, would otherwise
 * run down that hook's time limit.
 */
export const currentTestSnapshot =
  isSnapshotBuilder || readPgliteTestSnapshotPath("PGLITE_TEST_SNAPSHOT")
    ? undefined
    : await acquireDirectSnapshot({ environment: process.env });
