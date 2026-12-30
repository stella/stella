import { panic } from "better-result";

import type { SafeDb } from "@/api/db/safe-db";
import {
  attenuateSafeDb,
  composeSafeDb,
  onLiveMembership,
  onMatter,
  readInSnapshot,
  withSnapshotRunner,
} from "@/api/db/scoped";
import type { SnapshotSafeDb } from "@/api/db/scoped";

/**
 * Wrap every call of a handle and keep what else it can do: a snapshot read
 * and a handle over fewer matters, on live membership or for one matter go
 * through `intercept` too.
 * `intercept` receives what the call would have run on.
 */
export const interceptSafeDb = <TTransaction>(
  base: SnapshotSafeDb<TTransaction>,
  intercept: (run: SafeDb<TTransaction>) => SafeDb<TTransaction>,
): SnapshotSafeDb<TTransaction> =>
  composeSafeDb({
    run: intercept(base),
    runInSnapshot: intercept(async (fn) => await readInSnapshot(base, fn)),
    narrow: (workspaceIds) =>
      interceptSafeDb(attenuateSafeDb(base, workspaceIds), intercept),
    live: () => interceptSafeDb(onLiveMembership(base), intercept),
    matter: (matterId) => interceptSafeDb(onMatter(base, matterId), intercept),
  });

const unreachableDb: SafeDb = async () =>
  panic("The handler must not reach the database");

/** For a request that is refused before any database call. */
export const unreachableSafeDb = withSnapshotRunner(
  unreachableDb,
  unreachableDb,
);
