import { Result } from "better-result";
import { and, eq, not, sql } from "drizzle-orm";

import {
  WORKSPACE_STATUS,
  workspaceAcceptsWrites,
} from "@stll/api-contract/workspace-status";
import type { PermissionInput } from "@stll/permissions";

import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import { documentProcessingRuns, workspaces } from "@/api/db/schema";
import { runScopedWorkInTransaction } from "@/api/db/scoped";
import { captureError, createErrorCapture } from "@/api/lib/analytics/capture";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockChatThreadsBeforeMatterOnTx,
  lockMatterAccessAssignments,
  lockMemberAccessRow,
  lockOrganizationObjectIntentsForLifecycle,
  lockWorkspaceLifecycle,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { transactionResult } from "@/api/lib/db/transaction-abort";
import { endRunsWithoutMattersSoon } from "@/api/lib/desktop-runner/access-ended";
import { refuseEndingText } from "@/api/lib/entities/ending-text";
import { handoffCommittedEntityDeletionCleanupBatch } from "@/api/lib/entity-deletion-cleanup-handoff";
import { enqueueEntityDeletionCleanup } from "@/api/lib/entity-deletion-cleanup-queue";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isMemberRole } from "@/api/lib/member-roles";
import type { MemberRole } from "@/api/lib/member-roles";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  chatsOfDeletedMatter,
  completeWorkspaceDeletion,
  WorkspaceBillingHistoryError,
  workspaceRetainsBillingHistory,
} from "@/api/lib/organization-storage-teardown";
import { hasCurrentMemberPermission } from "@/api/lib/permission-authorization";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { flushWorkspaceSearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";
import type { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import {
  lockLegalHoldOrganization,
  requireNoHold,
} from "@/api/lib/workspaces/legal-holds/holds";
import { roleReachesMatterSql } from "@/api/lib/workspaces/matter-visibility";
import {
  lockMattersForSealing,
  sealMattersForDeletion,
} from "@/api/lib/workspaces/status-transition";

/** After a deadlock, or a chat of the matter that was being written. */
const WORKSPACE_DELETION_RETRIES = 2;

/** The right to delete a matter, for the deletion and the question before it. */
export const WORKSPACE_DELETION_PERMISSIONS = {
  workspace: ["delete"],
} as const satisfies PermissionInput;

export type WorkspaceDeletionDatabase = {
  transaction: <TResult>(
    callback: (tx: Transaction) => Promise<TResult>,
  ) => Promise<TResult>;
};

export type WorkspaceDeletionDependencies = {
  captureDeliveryError?: typeof captureError;
  database: WorkspaceDeletionDatabase;
  enqueueCleanup?: typeof enqueueEntityDeletionCleanup;
  flushWorkspaceSearchRepairs: typeof flushWorkspaceSearchRepairs;
};

/**
 * What becomes of text people saved in the matter and no version holds. No
 * default: every caller says whether a person has to be asked.
 */
export type UnpublishedText =
  | {
      type: "ask";
      /** The value of the question the person said yes to. */
      confirmed: string | undefined;
    }
  | { type: "endWithoutAsking" };

type ExecuteAuthorizedWorkspaceDeletionOptions = {
  actorUserId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  unpublishedText: UnpublishedText;
  workspaceId: SafeId<"workspace">;
};

export type WorkspaceDeletionOutcome =
  | { status: "deleted" }
  | { status: "document-processing-running" }
  | { status: "not-authorized" }
  | { status: "not-found" }
  | { status: "workspace-unavailable" };

type TransactionWorkspaceDeletionOutcome =
  | Exclude<WorkspaceDeletionOutcome, { status: "deleted" }>
  | {
      cleanupRequestIds: SafeId<"entityDeletionCleanupRequest">[];
      status: "deleted";
    }
  | { error: LegalHoldActiveError; status: "legal-hold" }
  | { error: HandlerError<409>; status: "unpublished-text" };

const lockAuthorizedActorRole = async ({
  actorUserId,
  organizationId,
  tx,
}: {
  actorUserId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  tx: Transaction;
}): Promise<MemberRole | null> => {
  // NO KEY UPDATE still waits for member-first access holds (FOR SHARE), role
  // changes and member removal, but stays compatible with the FOR KEY SHARE a
  // matter-first path (adding this user to the matter) takes after locking
  // the matter row; FOR UPDATE would deadlock against such a path.
  const actor = await lockMemberAccessRow({
    tx,
    organizationId,
    userId: actorUserId,
    mode: "no key update",
  });
  if (
    !actor ||
    !isMemberRole(actor.role) ||
    // Re-checks the actor's live role under the row lock; the request already
    // spent its credential's `workspace:delete` at the handler boundary.
    !hasCurrentMemberPermission(actor.role, WORKSPACE_DELETION_PERMISSIONS)
  ) {
    return null;
  }
  return actor.role;
};

const actorCanAccessWorkspace = async ({
  actorUserId,
  organizationId,
  tx,
  workspace,
}: {
  actorUserId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  tx: Transaction;
  workspace: { reachesByRole: boolean; id: SafeId<"workspace"> };
}): Promise<boolean> => {
  // This condition only preserves the assignment-lock scope: a matter the
  // actor's role reaches through its visibility needs no assignment lock. The
  // database rule in the later statement alone decides matter reach.
  if (!workspace.reachesByRole) {
    await lockMatterAccessAssignments({
      tx,
      organizationId,
      userId: actorUserId,
      workspaceIds: [workspace.id],
      mode: "update",
    });
  }
  const rows = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.id, workspace.id),
        eq(workspaces.organizationId, organizationId),
        memberReachesMatterSql(
          { organizationId, userId: actorUserId },
          workspaces.id,
        ),
      ),
    )
    .limit(1);
  return rows.length === 1;
};

/**
 * Whose text the deletion would end, read with the person's own rights: the
 * owner would also find text the person may not know about, and the dialog
 * would never have asked about it.
 */
const refuseUnseenEnding = async ({
  actorUserId,
  organizationId,
  tx,
  unpublishedText,
  workspaceId,
}: {
  actorUserId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  tx: Transaction;
  unpublishedText: UnpublishedText;
  workspaceId: SafeId<"workspace">;
}): Promise<HandlerError<409> | null> => {
  if (unpublishedText.type === "endWithoutAsking") {
    return null;
  }
  return await runScopedWorkInTransaction({
    tx,
    organizationId,
    userId: actorUserId,
    workspaceScope: {
      type: WORKSPACE_ACCESS_MODE.membership,
      serverValidatedWorkspaceIds: [workspaceId],
    },
    fn: async (scopedTx) =>
      await refuseEndingText({
        tx: scopedTx,
        organizationId,
        workspaceId,
        userId: actorUserId,
        ending: { type: "matter" },
        confirmedUnsavedText: unpublishedText.confirmed,
      }),
  });
};

const isKeptForBilling = async ({
  tx,
  organizationId,
  workspaceId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
}): Promise<boolean> =>
  (await tx.$count(
    workspaces,
    and(
      eq(workspaces.id, workspaceId),
      workspaceRetainsBillingHistory({ organizationId, workspaceId }),
    ),
  )) > 0;

const keptForBilling = (workspaceId: SafeId<"workspace">) =>
  new WorkspaceBillingHistoryError({
    message:
      "This matter has time, expenses or invoices and cannot be deleted. Archive it to keep its billing records intact.",
    workspaceId,
  });

/**
 * Reauthorize and complete one matter deletion in the owner transaction. Root
 * access stays contained in this command, which proves the actor and exact
 * tenant target again before performing lifecycle-wide cleanup.
 */
export const executeAuthorizedWorkspaceDeletion = async (
  {
    actorUserId,
    organizationId,
    recordAuditEvent,
    unpublishedText,
    workspaceId,
  }: ExecuteAuthorizedWorkspaceDeletionOptions,
  dependencies: WorkspaceDeletionDependencies,
): Promise<Result<WorkspaceDeletionOutcome, unknown>> => {
  const { database } = dependencies;
  const runTransaction = async (
    attempt = 0,
  ): Promise<
    Result<TransactionWorkspaceDeletionOutcome, WorkspaceBillingHistoryError>
  > => {
    try {
      return await transactionResult(
        async (body) => await withAggregateTransaction(database, body),
        // The runner is a lambda, so the transaction type cannot flow from it.
        async (tx: Transaction) => {
          await lockOrganizationObjectIntentsForLifecycle(tx, organizationId);
          await lockLegalHoldOrganization({ tx, organizationId });
          const actorRole = await lockAuthorizedActorRole({
            actorUserId,
            organizationId,
            tx,
          });
          if (actorRole === null) {
            return Result.ok({ status: "not-authorized" } as const);
          }

          // Before the matter's row, as every writer of a chat takes them.
          const chats = await chatsOfDeletedMatter({
            organizationId,
            tx,
            workspaceId,
          });
          await lockChatThreadsBeforeMatterOnTx({
            threadIds: chats.map(({ id }) => id),
            tx,
          });
          await lockWorkspaceLifecycle(tx, workspaceId);
          const closing = await lockMattersForSealing({
            tx,
            organizationId,
            workspaceIds: [workspaceId],
          });

          const workspaceRows = await tx
            .select({
              billingReference: workspaces.billingReference,
              clientId: workspaces.clientId,
              color: workspaces.color,
              id: workspaces.id,
              name: workspaces.name,
              reference: workspaces.reference,
              status: workspaces.status,
              reachesByRole: roleReachesMatterSql(actorRole),
            })
            .from(workspaces)
            .where(
              and(
                eq(workspaces.id, workspaceId),
                eq(workspaces.organizationId, organizationId),
              ),
            )
            .limit(1);
          const workspace = workspaceRows.at(0);
          if (!workspace) {
            return Result.ok({ status: "not-found" } as const);
          }

          const authorized = await actorCanAccessWorkspace({
            actorUserId,
            organizationId,
            tx,
            workspace,
          });
          if (!authorized) {
            return Result.ok({ status: "not-authorized" } as const);
          }
          const hold = await requireNoHold({
            tx,
            organizationId,
            target: { type: "matterDeletion", workspaceId },
          });
          if (hold.isErr()) {
            // Refused before any write: the locks taken so far end with the
            // transaction.
            return Result.ok({
              error: hold.error,
              status: "legal-hold",
            } as const);
          }
          if (!workspaceAcceptsWrites(workspace.status)) {
            return Result.ok({ status: "workspace-unavailable" } as const);
          }

          // A running OCR run may still write into the matter.
          const runningWork = await tx
            .select({ running: sql<number>`1`.as("running") })
            .from(documentProcessingRuns)
            .where(
              and(
                eq(documentProcessingRuns.workspaceId, workspaceId),
                eq(documentProcessingRuns.status, "running"),
              ),
            )
            .limit(1);
          if (runningWork.length > 0) {
            return Result.ok({
              status: "document-processing-running",
            } as const);
          }

          // Under the matter's lock and before any write: no text can arrive
          // between the answer and the deletion.
          const endingText = await refuseUnseenEnding({
            actorUserId,
            organizationId,
            tx,
            unpublishedText,
            workspaceId,
          });
          if (endingText !== null) {
            // No yes to the question could delete a matter kept for billing.
            if (await isKeptForBilling({ tx, organizationId, workspaceId })) {
              return Result.err(keptForBilling(workspaceId));
            }
            return Result.ok({
              error: endingText,
              status: "unpublished-text",
            } as const);
          }

          // audit: skip; internal write fence for the DELETE event below.
          const fenced = await sealMattersForDeletion({
            lock: closing,
            from: [WORKSPACE_STATUS.active],
            guard: not(
              workspaceRetainsBillingHistory({ organizationId, workspaceId }),
            ),
          });
          if (fenced.length === 0) {
            return Result.err(keptForBilling(workspaceId));
          }

          const teardown = await completeWorkspaceDeletion({
            organizationId,
            tx,
            workspaceId,
          });
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.DELETE,
            resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
            resourceId: workspaceId,
            changes: { deleted: { old: workspace, new: null } },
          });

          return Result.ok({
            cleanupRequestIds: teardown.requestIds,
            status: "deleted",
          } as const);
        },
      );
    } catch (error) {
      if (
        (getPgErrorCode(error) === PG_ERROR.DEADLOCK_DETECTED ||
          (HandlerError.is(error) && error.retryable === true)) &&
        attempt < WORKSPACE_DELETION_RETRIES
      ) {
        return await runTransaction(attempt + 1);
      }
      throw error;
    }
  };
  const attempted = await Result.tryPromise({
    try: async () => await runTransaction(),
    catch: (cause: unknown): unknown => cause,
  });
  if (Result.isError(attempted)) {
    return Result.err(attempted.error);
  }
  const deletion = attempted.value;
  if (Result.isError(deletion)) {
    return Result.err(deletion.error);
  }

  if (
    deletion.value.status === "legal-hold" ||
    deletion.value.status === "unpublished-text"
  ) {
    return Result.err(deletion.value.error);
  }
  if (deletion.value.status !== "deleted") {
    return Result.ok(deletion.value);
  }
  await handoffCommittedEntityDeletionCleanupBatch({
    captureDeliveryError: dependencies.captureDeliveryError ?? captureError,
    enqueueCleanup: dependencies.enqueueCleanup ?? enqueueEntityDeletionCleanup,
    requestIds: deletion.value.cleanupRequestIds,
  });
  // The delete has committed; a failed flush leaves its repair marks queued
  // for the scheduled drain and must not turn the outcome into a failure.
  await dependencies
    .flushWorkspaceSearchRepairs([workspaceId])
    .catch(
      createErrorCapture(
        handlerErrorContext(
          "executeAuthorizedWorkspaceDeletion.flushWorkspaceSearchRepairs",
        ),
      ),
    );
  return Result.ok({ status: "deleted" });
};

/**
 * The request entry point: binds the owner connection and the post-commit
 * search flush once, so the command above keeps both as required inputs, and
 * ends the runs on members' computers that hold the deleted matter.
 */
export const executeAuthorizedWorkspaceDeletionWithRoot = async (
  options: ExecuteAuthorizedWorkspaceDeletionOptions,
) => {
  const outcome = await executeAuthorizedWorkspaceDeletion(options, {
    database: rootDb,
    flushWorkspaceSearchRepairs,
  });
  if (outcome.isOk() && outcome.value.status === "deleted") {
    endRunsWithoutMattersSoon({ organizationId: options.organizationId });
  }
  return outcome;
};
