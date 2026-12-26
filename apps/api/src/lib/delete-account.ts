import { Result } from "better-result";
import { and, eq, exists, inArray, ne, not, sql } from "drizzle-orm";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { pushEach } from "@stll/collections";

import { member, organization } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import { workspaceMembers, workspaces } from "@/api/db/schema";
import {
  createAccountDeletionCleanupRequestDeps,
  enqueueAccountDeletionCleanup,
  processAccountDeletionCleanupRequest,
} from "@/api/lib/account-deletion-cleanup-queue";
import {
  ACCOUNT_DELETION_ERROR_CODE,
  assertUserIsNotSoleOrgOwner,
  clearWorkspaceLeadRole,
  collectUserOrganizationAndWorkspaceIds,
  deleteChatThreadsAndFileLinks,
  deleteConnectedCredentialsAndOAuthState,
  deleteDesktopEditSessionsAndHandoffs,
  deleteDesktopRunners,
  deleteFileComparisonUploads,
  deleteLibraryUsage,
  deletePdfSigningSessions,
  deletePendingUploads,
  deletePersonalAiMemories,
  deletePersonalBillingRates,
  deletePersonalRecords,
  deletePersonalWorkspaceViewTemplatesAndAgentSkills,
  deletePrivateLegalReaderAnswers,
  deletePushDevices,
  deleteSearchHistory,
  deleteUserFiles,
  reassignActiveTaskAssignmentsAndDropMemberships,
  recordAccountDeletionRequest,
  resetFolioCollabUserState,
  revokeAuthCredentialsAndInvitations,
  revokeOAuthTokensAndGrants,
  selectActiveTaskAssignments,
} from "@/api/lib/account-deletion-steps";
import { captureError, detached } from "@/api/lib/analytics/capture";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { runConfirmedTransaction } from "@/api/lib/confirmation-otp";
import {
  anonymizeDeletedAccountRow,
  lockAccountRow,
  readAccountEmail,
} from "@/api/lib/db/account-row";
import { lockAccountDirectoryRows } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import { LIMITS } from "@/api/lib/limits";
import { tryLockAccountMemberCleanup } from "@/api/lib/member-assignment-offboarding";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";
import {
  announceContactSetChanged,
  announceSignalSetChanged,
  broadcastOrganizationResourceSetUpdated,
} from "@/api/lib/resource-realtime";
import { selectTaskRecipients } from "@/api/lib/tasks/assignment-membership";
import { heldMatterIdsForAccount } from "@/api/lib/workspaces/legal-holds/holds";

export { ACCOUNT_DELETION_ERROR_CODE };

/**
 * Fetches the user email by ID.
 */
export const getUserEmail = async (
  currentUserId: SafeId<"user">,
): Promise<Result<string, HandlerError>> =>
  await Result.tryPromise({
    try: async () => {
      const email = await readAccountEmail(currentUserId);
      if (email === undefined) {
        throw new HandlerError({
          status: 404,
          message: "User not found",
        });
      }
      return email;
    },
    catch: (err) =>
      err instanceof HandlerError
        ? err
        : new HandlerError({
            status: 500,
            message: "Database query failed",
            cause: err,
          }),
  });

export const ORGANIZATION_OWNERSHIP = {
  soleOwner: "sole_owner",
  notSoleOwner: "not_sole_owner",
} as const;

type OrganizationOwnership =
  | { type: typeof ORGANIZATION_OWNERSHIP.soleOwner; orgName: string }
  | { type: typeof ORGANIZATION_OWNERSHIP.notSoleOwner };

/**
 * Checks if the user is the sole owner of any organization they belong to.
 */
export const checkUserOrganizationOwnership = async (
  currentUserId: string,
): Promise<Result<OrganizationOwnership, HandlerError>> =>
  await Result.tryPromise({
    try: async () => {
      const ownedOrgs = await rootDb
        .select({
          orgId: member.organizationId,
          orgName: organization.name,
        })
        .from(member)
        .innerJoin(organization, eq(organization.id, member.organizationId))
        .where(and(eq(member.userId, currentUserId), eq(member.role, "owner")));

      const ownedOrgIds = ownedOrgs.map((org) => org.orgId);
      if (ownedOrgIds.length === 0) {
        return { type: ORGANIZATION_OWNERSHIP.notSoleOwner };
      }

      const orgIdsWithOtherOwners = new Set(
        (
          await rootDb
            .select({ orgId: member.organizationId })
            .from(member)
            .where(
              and(
                inArray(member.organizationId, ownedOrgIds),
                eq(member.role, "owner"),
                ne(member.userId, currentUserId),
              ),
            )
        ).map((row) => row.orgId),
      );

      const soleOwnedOrg = ownedOrgs.find(
        (org) => !orgIdsWithOtherOwners.has(org.orgId),
      );
      if (soleOwnedOrg) {
        return {
          type: ORGANIZATION_OWNERSHIP.soleOwner,
          orgName: soleOwnedOrg.orgName,
        };
      }

      return { type: ORGANIZATION_OWNERSHIP.notSoleOwner };
    },
    catch: (err) =>
      new HandlerError({
        status: 500,
        message: "Database query failed",
        cause: err,
      }),
  });

export type ActiveTaskAssignment = {
  assigneeId: string;
  entityId: string;
  role: "assignee" | "reviewer";
  taskName: string;
  workspaceId: string;
  workspaceName: string;
};

export type WorkspaceMemberInfo = {
  workspaceId: string;
  userId: string;
  userName: string;
};

/**
 * Fetches the active tasks assigned to the user and who can take each of them over.
 */
export const getPendingTasksAndMembers = async (
  currentUserId: string,
): Promise<
  Result<
    { tasks: ActiveTaskAssignment[]; members: WorkspaceMemberInfo[] },
    HandlerError
  >
> =>
  await Result.tryPromise({
    try: async () => {
      const userAssignments = await selectActiveTaskAssignments(
        rootDb,
        currentUserId,
      );

      if (userAssignments.length > LIMITS.accountDeletionTaskAssignmentsMax) {
        throw new HandlerError({
          status: 400,
          message:
            "Too many active task assignments to reassign during account deletion.",
        });
      }

      const tasks = userAssignments.map((assignment) => ({
        assigneeId: assignment.assigneeId,
        entityId: assignment.entityId,
        role: assignment.role,
        taskName: assignment.taskName,
        workspaceId: assignment.workspaceId,
        workspaceName: assignment.workspaceName,
      }));

      const workspaceIds = [
        ...new Set(userAssignments.map((a) => a.workspaceId)),
      ];

      const onTeam = exists(
        rootDb
          .select({ one: sql`1` })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, workspaces.id),
              eq(workspaceMembers.userId, member.userId),
            ),
          ),
      );
      const candidatesMax = LIMITS.accountDeletionTaskReassignmentCandidatesMax;
      const team =
        workspaceIds.length > 0
          ? await selectTaskRecipients(rootDb, {
              workspaceIds,
              where: and(ne(member.userId, currentUserId), onTeam),
              limit: candidatesMax + 1,
            })
          : [];

      if (team.length > candidatesMax) {
        throw new HandlerError({
          status: 400,
          message:
            "Too many workspace members to load for account deletion task reassignment.",
        });
      }

      // People who reach a matter by role fill the room the teams leave: a
      // matter open to a large firm must not stop anyone deleting an account.
      const room = candidatesMax - team.length;
      const byRole =
        workspaceIds.length > 0 && room > 0
          ? await selectTaskRecipients(rootDb, {
              workspaceIds,
              where: and(ne(member.userId, currentUserId), not(onTeam)),
              limit: room,
            })
          : [];
      const otherMembers = [...team, ...byRole];

      return {
        tasks,
        members: otherMembers,
      };
    },
    catch: (err) =>
      err instanceof HandlerError
        ? err
        : new HandlerError({
            status: 500,
            message: "Database query failed",
            cause: err,
          }),
  });

/**
 * Verifies the OTP and deletes the user from the database.
 *
 * Each deletion/update step lives in `account-deletion-steps.ts`, called
 * here in the same order the transaction has always run them (see that
 * file for the FK-ordering comments preserved on each step). The
 * `account-deletion-coverage.test.ts` guard checks that every table with a
 * foreign key to the auth user table is either DB-cascaded or explicitly
 * handled by one of these steps.
 */
export const verifyAndDeleteUser = async (
  currentUserId: SafeId<"user">,
  email: string,
  code: string,
  reassignments?: readonly {
    entityId: SafeId<"entity">;
    reassignedUserId: string;
  }[],
): Promise<Result<void, HandlerError>> =>
  await Result.tryPromise({
    try: async () => {
      const deletionRequestId = createSafeId<"accountDeletionRequest">();
      const s3KeysToDelete: string[] = [];
      let retainedWorkspaceIds: SafeId<"workspace">[] = [];
      const memberOfOrganizationIds: SafeId<"organization">[] = [];

      // The code is consumed inside the deletion transaction, after every
      // lock the deletion needs. A busy matter refuses before the code is
      // read, and any refusal after a correct code rolls the consume back, so
      // the same code retries. A wrong or expired code commits its burn.
      const deletion = await runConfirmedTransaction({
        confirmation: {
          purpose: "delete-account",
          email,
          code,
          errorCode: {
            invalid: ACCOUNT_DELETION_ERROR_CODE.otpInvalid,
            expired: ACCOUNT_DELETION_ERROR_CODE.otpExpired,
          },
        },
        beforeConsume: async (tx) => {
          // Directory rows, the account, then its organizations' hold fences.
          await lockAccountDirectoryRows(tx, currentUserId);
          await lockAccountRow(tx, currentUserId);
          const { organizationIds } =
            await collectUserOrganizationAndWorkspaceIds(tx, currentUserId);
          retainedWorkspaceIds = await heldMatterIdsForAccount({
            tx,
            organizationIds,
            userId: currentUserId,
          });
          // Ownership check with SELECT FOR UPDATE locks on owner rows.
          await assertUserIsNotSoleOrgOwner(tx, currentUserId);
          // Organization membership -> every affected matter, without waiting.
          await tryLockAccountMemberCleanup(tx, currentUserId);
        },
        afterConsume: async (tx) => {
          const { organizationIds, workspaceIds } =
            await collectUserOrganizationAndWorkspaceIds(tx, currentUserId);
          pushEach(memberOfOrganizationIds, organizationIds);

          // The user row is retained for historical attribution in collaborative
          // records. Account deletion revokes access and clears private profile
          // fields, but completed/cancelled task history can still show who did
          // the work with a deleted-account marker.

          await revokeAuthCredentialsAndInvitations({
            tx,
            currentUserId,
            email,
          });
          await revokeOAuthTokensAndGrants(tx, currentUserId);
          await deleteConnectedCredentialsAndOAuthState(tx, currentUserId);
          await clearWorkspaceLeadRole(tx, currentUserId);
          await resetFolioCollabUserState({
            tx,
            currentUserId,
            retainedWorkspaceIds,
          });

          const taskReassignmentCount =
            await reassignActiveTaskAssignmentsAndDropMemberships({
              tx,
              currentUserId,
              deletionRequestId,
              reassignments,
            });

          await deleteDesktopEditSessionsAndHandoffs({
            tx,
            currentUserId,
            s3KeysToDelete,
            retainedWorkspaceIds,
          });
          await deletePdfSigningSessions({ tx, currentUserId });
          await deletePendingUploads({
            tx,
            currentUserId,
            s3KeysToDelete,
            retainedWorkspaceIds,
          });
          await deleteFileComparisonUploads({
            tx,
            currentUserId,
            s3KeysToDelete,
          });
          const storageCleanupNotBefore = await deleteUserFiles({
            tx,
            currentUserId,
            s3KeysToDelete,
            retainedWorkspaceIds,
          });
          await deleteChatThreadsAndFileLinks({
            tx,
            currentUserId,
            retainedWorkspaceIds,
          });
          await deletePrivateLegalReaderAnswers(tx, currentUserId);
          await deletePersonalAiMemories(tx, currentUserId);
          await deletePersonalWorkspaceViewTemplatesAndAgentSkills(
            tx,
            currentUserId,
          );
          await deletePersonalBillingRates(tx, currentUserId);
          await deleteSearchHistory(tx, currentUserId);
          await deletePushDevices(tx, currentUserId);
          await deleteDesktopRunners(tx, currentUserId);
          await deletePersonalRecords(tx, currentUserId);
          await deleteLibraryUsage(tx, currentUserId);

          await recordAccountDeletionRequest({
            tx,
            deletionRequestId,
            currentUserId,
            organizationIds,
            workspaceIds,
            taskReassignmentCount,
            s3KeysToDelete,
            storageCleanupNotBefore,
            retainedWorkspaceIds,
          });

          await anonymizeDeletedAccountRow(tx, currentUserId);
        },
      });
      if (Result.isError(deletion)) {
        throw deletion.error;
      }

      // The deletion cleared the account's attorney assignments on contacts.
      for (const organizationId of memberOfOrganizationIds) {
        announceContactSetChanged(organizationId);
        // It removed the account's skills, whose law signals others may see.
        announceSignalSetChanged(organizationId);
        // The member list, and every name read through it, lost the account.
        broadcastOrganizationResourceSetUpdated(
          organizationId,
          RESOURCE_TYPE.ORGANIZATION,
        );
      }

      if (s3KeysToDelete.length > 0) {
        await enqueueStorageCleanupOrLog(deletionRequestId);
      }
    },
    catch: (err) =>
      err instanceof HandlerError
        ? err
        : new HandlerError({
            status: 500,
            message: "Database operation failed",
            cause: err,
          }),
  });

const enqueueStorageCleanupOrLog = async (
  deletionRequestId: SafeId<"accountDeletionRequest">,
): Promise<void> => {
  try {
    await enqueueAccountDeletionCleanup(deletionRequestId);
  } catch (error) {
    captureError(
      error,
      handlerErrorContext("lib.enqueueStorageCleanupOrLog", {
        deletionRequestId,
      }),
    );
    logger.error("account_deletion_cleanup.enqueue_failed", {
      "error.type": errorTag(error),
      deletionRequestId,
    });

    detached(
      async () =>
        processAccountDeletionCleanupRequest(
          deletionRequestId,
          createAccountDeletionCleanupRequestDeps(rootDb),
        ).catch((cleanupError: unknown) => {
          captureError(
            cleanupError,
            handlerErrorContext("lib.enqueueStorageCleanupOrLog.cleanupError", {
              deletionRequestId,
            }),
          );
          logger.error("account_deletion_cleanup.inline_failed", {
            "error.type": errorTag(cleanupError),
            deletionRequestId,
          });
        }),
      "delete-account.process-account-deletion-cleanup-request",
    );
  }
};
