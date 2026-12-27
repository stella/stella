import { Result } from "better-result";
import { and, asc, count, eq, isNotNull, lt, sql } from "drizzle-orm";

import { accountDeletionRemainders } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  deleteHoldGovernedContent,
  recordAccountDeletionRequest,
  resetFolioCollabUserState,
} from "@/api/lib/account-deletion-steps";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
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
  releasedHoldWithinGrace,
} from "@/api/lib/workspaces/legal-holds/holds";
import type { AccountContentScope } from "@/api/lib/workspaces/legal-holds/holds";

export const FINISH_ACCOUNT_DELETIONS_TASK =
  "legalHolds.finishAccountDeletions" as const;

/** Accounts one run looks at; the least recently checked go first. */
const FINISH_ACCOUNT_DELETIONS_BATCH_SIZE = 20;

const AUDIT_EXECUTION = {
  performer: {
    id: "account-deletion-finish",
    name: "Account deletion finish",
    type: "service" as const,
  },
  trigger: { source: FINISH_ACCOUNT_DELETIONS_TASK, type: "system" as const },
};

const remainderOf = ({ organizationId, userId }: AccountContentScope) =>
  and(
    eq(accountDeletionRemainders.userId, userId),
    eq(accountDeletionRemainders.organizationId, organizationId),
  );

/** The account goes to the back of the line. */
const setChecked = async (
  tx: Transaction,
  account: AccountContentScope,
  change: { failureReason?: string | null } = {},
) => {
  // audit: skip - marks when a deleted account was last checked; finishing it records the deletion.
  await tx
    .update(accountDeletionRemainders)
    .set({ checkedAt: sql`now()`, ...change })
    .where(remainderOf(account));
};

/**
 * One account in one organization, in its own transaction: the steps of the
 * account's deletion again, under the organization's hold fence, so a hold
 * placed since the last run keeps what it covers. Nothing goes while a hold
 * was released only lately. The objects freed go through the storage queue of
 * account deletions, which reads pending requests itself.
 */
const finishOneAccount = async (
  db: SchedulerDb,
  account: AccountContentScope,
) =>
  await withAggregateTransaction(db, async (tx) => {
    const { organizationId, userId } = account;
    await lockLegalHoldOrganization({ tx, organizationId, mode: "share" });
    if (await releasedHoldWithinGrace(tx, organizationId)) {
      await setChecked(tx, account);
      return { finished: false };
    }
    await tryLockDeletedAccountContent(tx, account);
    const before = await countAccountContent(tx, account);
    const s3KeysToDelete: string[] = [];
    const step = { tx, currentUserId: userId, organizationId };
    await resetFolioCollabUserState(step);
    await deleteHoldGovernedContent({ ...step, s3KeysToDelete });
    const kept = await countAccountContent(tx, account);
    if (before > kept) {
      await recordAuditGroups({
        tx,
        groups: [
          {
            bindings: {
              execution: AUDIT_EXECUTION,
              organizationId,
              workspaceId: null,
              userId: TENANT_SYSTEM_ACTOR.accountDeletionFinish,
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
                  deletedRecords: before - kept,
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
        retainedWorkspaceIds: [],
      });
    }
    if (kept > 0) {
      await setChecked(tx, account, { failureReason: null });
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
    await setChecked(tx, account, { failureReason: failureReason ?? known });
    return failureReason !== null && failureReason !== known;
  });

/**
 * Finish account deletions that left content a legal hold retained. An
 * account that fails, or whose chats or matters are in use, gives up its
 * place and leaves the others to run. It is reported once for each reason; as
 * long as it fails, every run counts it (`accountDeletions.failing`).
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
  const [failing] = await db
    .select({ count: count() })
    .from(accountDeletionRemainders)
    .where(isNotNull(accountDeletionRemainders.failureReason));
  logger.info("scheduler.account_deletions_finished", {
    "accountDeletions.checked": items.length,
    "accountDeletions.finished": finished,
    "accountDeletions.failed": failed,
    "accountDeletions.failing": failing?.count ?? 0,
  });
};
