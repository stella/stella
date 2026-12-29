import { Result, TaggedError } from "better-result";
import { and, asc, count, eq, isNotNull, lt, sql } from "drizzle-orm";

import { abortTransaction } from "@/api/db/safe-db";
import { accountDeletionRemainders } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  deleteHoldGovernedContent,
  recordAccountDeletionRequest,
  releaseFolioCollabSeedClaims,
} from "@/api/lib/account-deletion-steps";
import type { ErasureActor } from "@/api/lib/account-deletion-steps";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { endQueuedMessagesOfDeletedAccounts } from "@/api/lib/chat/deleted-accounts-queued-messages";
import { deleteReleasedQueuedMessages } from "@/api/lib/chat/kept-queued-messages";
import { isAccountDeleted, lockAccountRow } from "@/api/lib/db/account-row";
import {
  lockAccountDeletionRemainder,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { errorFingerprint } from "@/api/lib/errors/utils";
import { tryLockDeletedAccountContent } from "@/api/lib/member-assignment-offboarding";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import {
  countAccountContent,
  lockLegalHoldOrganization,
  readHeldMatterIdsForAccount,
  releasedHoldWithinGrace,
} from "@/api/lib/workspaces/legal-holds/holds";
import type { AccountContentScope } from "@/api/lib/workspaces/legal-holds/holds";

export const FINISH_ACCOUNT_DELETIONS_TASK =
  "legalHolds.finishAccountDeletions" as const;

/** Accounts one run looks at; the least recently checked go first. */
const FINISH_ACCOUNT_DELETIONS_BATCH_SIZE = 20;

/** The sweep acts, not the person: every event it writes says so. */
export const SWEEP_ACTOR = {
  userId: TENANT_SYSTEM_ACTOR.accountDeletionFinish,
  execution: {
    performer: {
      id: "account-deletion-finish",
      name: "Account deletion finish",
      type: "service",
    },
    trigger: { source: FINISH_ACCOUNT_DELETIONS_TASK, type: "system" },
  },
} as const satisfies ErasureActor;

/** The work list names an account that is not deleted: nothing of it goes. */
class ListedAccountNotDeletedError extends TaggedError(
  "ListedAccountNotDeletedError",
)<{
  message: string;
}> {}

const remainderOf = ({ organizationId, userId }: AccountContentScope) =>
  and(
    eq(accountDeletionRemainders.userId, userId),
    eq(accountDeletionRemainders.organizationId, organizationId),
  );

/** The account goes to the back of the line, with why this look failed, if it did. */
const setChecked = async (
  tx: Transaction,
  account: AccountContentScope,
  failureReason: string | null,
) => {
  // audit: skip - marks when a deleted account was last checked; finishing it records the deletion.
  await tx
    .update(accountDeletionRemainders)
    .set({ checkedAt: sql`now()`, failureReason })
    .where(remainderOf(account));
};

/**
 * One account in one organization, in its own transaction: the steps of the
 * account's deletion again, under the organization's hold fence, so a hold
 * placed since the last run keeps what it covers. The list was read before the
 * locks, so the entry and the account's deletion are read again under them.
 * Nothing goes while a hold was released only lately. The objects freed go
 * through the storage queue of account deletions, which reads pending requests
 * itself.
 */
const finishOneAccount = async (
  db: SchedulerDb,
  account: AccountContentScope,
) =>
  await withAggregateTransaction(db, async (tx) => {
    const { organizationId, userId } = account;
    // The account before the fence, as in the deletion itself.
    await lockAccountRow(tx, userId);
    await lockLegalHoldOrganization({ tx, organizationId, mode: "share" });
    if (
      (await lockAccountDeletionRemainder({ tx, ...account })) === undefined
    ) {
      return { finished: false };
    }
    if (!(await isAccountDeleted(tx, userId))) {
      abortTransaction(
        new ListedAccountNotDeletedError({
          message: "The work list names an account that is not deleted",
        }),
      );
    }
    if (await releasedHoldWithinGrace(tx, organizationId)) {
      await setChecked(tx, account, null);
      return { finished: false };
    }
    const swept = await tryLockDeletedAccountContent(tx, account);
    const s3KeysToDelete: string[] = [];
    const step = {
      tx,
      currentUserId: userId,
      swept,
      actor: SWEEP_ACTOR,
    };
    const releasedDocumentClaims = await releaseFolioCollabSeedClaims(step);
    const { deletedRecords, clearedMemoryAuthors } =
      await deleteHoldGovernedContent({
        ...step,
        s3KeysToDelete,
      });
    const kept = await countAccountContent(tx, account);
    if (deletedRecords + releasedDocumentClaims + clearedMemoryAuthors > 0) {
      await recordAuditGroups({
        tx,
        groups: [
          {
            bindings: {
              ...SWEEP_ACTOR,
              organizationId,
              workspaceId: null,
            },
            events: [
              {
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
                resourceId: organizationId,
                metadata: {
                  change: "account-retained-content-deleted",
                  accountId: userId,
                  reason: "legal_hold_released",
                  deletedRecords,
                  releasedDocumentClaims,
                  clearedMemoryAuthors,
                },
              },
            ],
          },
        ],
      });
    }
    if (s3KeysToDelete.length > 0) {
      await recordAccountDeletionRequest({
        tx,
        deletionRequestId: createSafeId<"accountDeletionRequest">(),
        currentUserId: userId,
        organizationIds: [organizationId],
        workspaceIds: [],
        taskReassignmentCount: 0,
        s3KeysToDelete,
        retainedWorkspaceIds: await readHeldMatterIdsForAccount({
          tx,
          organizationIds: [organizationId],
          userId,
        }),
      });
    }
    if (kept > 0) {
      await setChecked(tx, account, null);
      return { finished: false };
    }
    // audit: skip - the work list of this sweep; the deletion above is audited.
    await tx.delete(accountDeletionRemainders).where(remainderOf(account));
    return { finished: true };
  });

/** An account whose finish stopped on an error; a later run tries it again. */
const accountDeletionFinishFailed = failureSink({
  event: "legal_holds.account_deletion_finish_failed",
  expected: [],
});

/** A failed account that kept its place: it stays among the next run's first. */
const accountDeletionMarkFailed = failureSink({
  event: "legal_holds.account_deletion_mark_failed",
  expected: [],
});

/** The queues that wait for a deleted account were not read; the next run reads them. */
const deletedAccountQueuesUnread = failureSink({
  event: "legal_holds.deleted_account_queues_unread",
  expected: [],
});

/**
 * What failed: the error's classes and codes, the database's included, without
 * the place in the code, which moves with every release.
 */
const failureReasonOf = (error: unknown): string =>
  Object.entries(errorFingerprint(error))
    .filter(
      ([field]) => field.startsWith("error.") && !field.endsWith(".frame"),
    )
    .map(([, value]) => value)
    .join(":");

/**
 * Send an account whose finish rolled back to the back of the line. Whether
 * it had not failed for this reason before; no reason when its run ended.
 */
const markFailed = async (
  db: SchedulerDb,
  account: AccountContentScope,
  failureReason: string | null,
): Promise<boolean> =>
  await withAggregateTransaction(db, async (tx) => {
    const before = await tx
      .select({ failureReason: accountDeletionRemainders.failureReason })
      .from(accountDeletionRemainders)
      .where(remainderOf(account));
    const known = before.at(0)?.failureReason ?? null;
    await setChecked(tx, account, failureReason ?? known);
    return failureReason !== null && failureReason !== known;
  });

/**
 * Finish account deletions that left content a legal hold retained. An
 * account that fails, or whose chats or matters are in use, gives up its
 * place and leaves the others to run. It is reported once for each reason; as
 * long as it fails, every run counts it (`accountDeletions.failing`). The run
 * also ends what a deleted account still has queued in other people's chats,
 * and deletes the messages kept when they left a chat's queue that no hold
 * retains any more.
 */
export const finishAccountDeletions: SchedulerTask = async ({
  db,
  dueAt,
  logger,
  signal,
}) => {
  signal.throwIfAborted();
  const { items } = await withAggregateTransaction(
    db,
    async (tx) =>
      await readCursorPage(
        tx
          .select({
            organizationId: accountDeletionRemainders.organizationId,
            userId: accountDeletionRemainders.userId,
          })
          .from(accountDeletionRemainders)
          .where(
            lt(
              accountDeletionRemainders.checkedAt,
              sql`${dueAt.toDate().toISOString()}::timestamptz`,
            ),
          )
          .orderBy(
            asc(accountDeletionRemainders.checkedAt),
            asc(accountDeletionRemainders.userId),
            asc(accountDeletionRemainders.organizationId),
          ),
        {
          limit: FINISH_ACCOUNT_DELETIONS_BATCH_SIZE,
          cursorForItem: (account) =>
            `${account.userId}:${account.organizationId}`,
        },
      ),
  );
  let finished = 0;
  let failed = 0;
  for (const { organizationId, userId } of items) {
    signal.throwIfAborted();
    const account = { organizationId, userId: brandPersistedUserId(userId) };
    const outcome = await Result.tryPromise({
      // db-await-in-loop: one transaction per account of a bounded batch, so a failing one undoes only its own work
      try: async () => await finishOneAccount(db, account),
      catch: (error) => error,
    });
    if (Result.isOk(outcome)) {
      finished += outcome.value.finished ? 1 : 0;
      continue;
    }
    const ctx = { organizationId };
    // An account stopped with its run did not fail, and it gives up its place
    // all the same: it must not be the first one the next run takes either.
    const reason = signal.aborted ? null : failureReasonOf(outcome.error);
    const isNew = await Result.tryPromise(
      // db-await-in-loop: only for an account that failed, after its own transaction rolled back
      async () => await markFailed(db, account, reason),
    );
    if (Result.isError(isNew)) {
      observeFailure(isNew.error, { sink: accountDeletionMarkFailed, ctx });
    }
    // Without its mark nothing says the failure was reported before.
    if (reason !== null && isNew.unwrapOr(true)) {
      observeFailure(outcome.error, { sink: accountDeletionFinishFailed, ctx });
    }
    signal.throwIfAborted();
    failed += 1;
  }
  signal.throwIfAborted();
  const queues = await Result.tryPromise({
    try: async () =>
      await endQueuedMessagesOfDeletedAccounts(db, {
        actor: SWEEP_ACTOR,
        order: dueAt.toDate().toISOString(),
        signal,
      }),
    catch: (error) => error,
  });
  signal.throwIfAborted();
  // The rest of the run does not depend on it.
  if (Result.isError(queues)) {
    observeFailure(queues.error, { sink: deletedAccountQueuesUnread, ctx: {} });
  }
  const deletedQueuedMessages = await deleteReleasedQueuedMessages(db, {
    source: FINISH_ACCOUNT_DELETIONS_TASK,
  });
  const [failing] = await db
    .select({ count: count() })
    .from(accountDeletionRemainders)
    .where(isNotNull(accountDeletionRemainders.failureReason));
  logger.info("scheduler.account_deletions_finished", {
    "accountDeletions.checked": items.length,
    "accountDeletions.finished": finished,
    "accountDeletions.failed": failed,
    "accountDeletions.failing": failing?.count ?? 0,
    "keptQueueEntries.deleted": deletedQueuedMessages,
    ...(Result.isOk(queues) && {
      "queueEntries.ended": queues.value.ended,
      "queueEntries.failed": queues.value.failed,
    }),
  });
};
