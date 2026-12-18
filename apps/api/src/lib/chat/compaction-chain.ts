import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { chatThreadCompactions, chatThreads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionScopedCount } from "@/api/lib/db/transitions";

type ChatCompactionChainsProps = {
  /** The threads' ids: one id, or a query that selects them. */
  threadIds: SQL;
  tx: Transaction;
};

/**
 * Move the threads' compaction epoch, so a summary in flight that read rows a
 * write changes is refused when it tries to install itself.
 *
 * Written as a statement so the bump does not drag `chat_threads`'
 * `$onUpdate` columns (the list-ordering stamp and the rollback token) along
 * with it. Its row lock is the one the compactor's advance takes, so the two
 * serialize on the thread.
 */
export const advanceChatCompactionEpochs = async ({
  threadIds,
  tx,
}: ChatCompactionChainsProps): Promise<void> => {
  // audit: skip - derived compaction chain marker
  await tx.execute(
    sql`update ${chatThreads} set compaction_epoch = compaction_epoch + 1 where ${chatThreads.id} in (${threadIds})`,
  );
};

export const retireActiveChatCompactions = async ({
  threadIds,
  tx,
}: ChatCompactionChainsProps): Promise<void> => {
  // audit: skip - derived compaction checkpoint cache; no user-authored state change
  await transitionScopedCount({
    tx,
    spec: TRANSITIONS.chatThreadCompactions,
    where: sql`${chatThreadCompactions.threadId} in (${threadIds})`,
    options: { from: ["active"], to: "stale" },
    recordTransitionAuditEvent: () => undefined,
  });
};

/**
 * Invalidate the threads' compaction chains after an edit, replay, or delete.
 *
 * Retires the active checkpoint and bumps the thread's compaction epoch, and
 * does both in one place on purpose. Retiring the checkpoint alone is invisible
 * to a compaction of a thread that has none: nothing is marked stale, so a run
 * in flight would compare `null === null` and accept a summary built from the
 * content this call is invalidating. The epoch is the signal that survives that
 * case, so it must move wherever the checkpoint does.
 */
export const invalidateChatCompactionChains = async ({
  threadIds,
  tx,
}: ChatCompactionChainsProps): Promise<void> => {
  await retireActiveChatCompactions({ threadIds, tx });
  await advanceChatCompactionEpochs({ threadIds, tx });
};
