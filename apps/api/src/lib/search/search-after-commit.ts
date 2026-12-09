import { afterCommit } from "@/api/lib/idempotency/commit-effects";

/**
 * The one way a mutation starts its search flush or activity sync: once its
 * writes are committed, off the request. Under a replayable request every handler
 * transaction is a savepoint of the receipt's, so a flush started when the
 * handler's own transaction returns runs before the commit, finds no marks
 * and leaves the new source unsearchable until the standing drain. Start the
 * flush after the caller's last transaction has returned, never inside one;
 * `startFlush` detaches the flush under its call site's own label.
 * `flush-after-commit.census.test.ts` holds every such call to this owner.
 */
export const flushSearchAfterCommit = (startFlush: () => void): void => {
  afterCommit(startFlush);
};
