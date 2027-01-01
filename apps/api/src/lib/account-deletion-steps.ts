import { Result } from "better-result";
import {
  and,
  count,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  or,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";

import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";
import { Temporal } from "@stll/time";

import { ACCOUNT_ERASURE_USER_SETTING } from "@/api/db/account-erasure-policies";
import { agentDelegation, agentRegistration } from "@/api/db/agent-auth-schema";
import {
  account,
  apikey,
  invitation,
  member,
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
  organizationSsoDomain,
  organizationSsoPendingMember,
  organizationTrustedIssuer,
  scimIdentityTombstone,
  scimProjectionGrant,
  scimSubject,
  scimUser,
  session,
  ssoProvider,
  twoFactor,
} from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { abortTransaction } from "@/api/db/safe-db";
import {
  accountDeletionEffectChunks,
  accountDeletionRemainders,
  accountDeletionRequests,
  accountExports,
  agentSkillLawMemberSettings,
  agentSkills,
  aiMemories,
  billingDraftUserSettings,
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  chatAgentPermissions,
  chatBrowserSiteGrants,
  chatBrowserSiteNotes,
  chatLimitReminders,
  chatRunOnUserChoices,
  chatSubagentRuns,
  chatThreadReaderStates,
  chatThreads,
  chatThreadShares,
  chatToolGrants,
  citationStyleUserChoices,
  clipboardPinEnvelopes,
  contacts,
  correspondence,
  correspondenceAllowedSenders,
  correspondenceFilers,
  desktopEditHandoffs,
  desktopEditSessions,
  desktopPresence,
  desktopRunnerRuns,
  desktopRunners,
  dictationLearnedFixes,
  entities,
  feedbackReports,
  fileChatThreads,
  fileComparisonUploads,
  folioCollabRooms,
  folioCollabRoomTokens,
  inboxItemMarks,
  legalReaderAnnotations,
  legalReaderAnswers,
  libraryUsageEvents,
  libraryUsageItems,
  mcpOAuthState,
  mcpUserConnections,
  mcpWebHandoff,
  outboundActions,
  pdfSigningSessions,
  pendingUploads,
  pushDevices,
  rateEntries,
  savedSearches,
  savedTimeNarratives,
  searchHistoryCountryClears,
  searchHistoryEntries,
  searchHistoryOwners,
  searchHistoryTombstones,
  securityEmailLog,
  sharepointConnections,
  sharepointOAuthState,
  skillBlindTests,
  skillBuilds,
  taskAssignees,
  templateLookupFormatUserDefaults,
  timerActivityDevices,
  timeTimers,
  unsavedDocumentCopies,
  userFiles,
  userProfessionalUseAcceptances,
  WORK_OBLIGATION_EVENT_TYPE,
  WORK_OBLIGATION_STATUS,
  workObligationEvents,
  workObligations,
  workspaceMembers,
  workspaces,
  workspaceViewTemplates,
} from "@/api/db/schema";
import { runScopedWorkInTransaction } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import {
  ACTIVE_TASK_REASSIGNMENT_STATUSES,
  buildAccountDeletionTaskReassignmentTargets,
  validateAccountDeletionTaskReassignmentTargets,
} from "@/api/lib/account-deletion-reassignment";
import { ACCOUNT_EXPORT_LIMITS } from "@/api/lib/account-export/constants";
import { arrayOrEmpty } from "@/api/lib/array";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
  libraryUsageAuditEvent,
  recordAuditGroups,
  searchHistoryAuditEvent,
} from "@/api/lib/audit-log";
import type { AuditEvent, AuditExecutionContext } from "@/api/lib/audit-log";
import {
  expireDesktopEditHandoffs,
  revokeAllUserOAuthTokens,
  revokeAllUserSessions,
} from "@/api/lib/auth-artifacts";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  BUFFER_INTENT_STALE_MS,
  preserveBufferObjectCleanupIntents,
} from "@/api/lib/buffer-intent-reconciliation";
import type { ChatRunPings } from "@/api/lib/chat/chat-run-pings";
import {
  holdsChatThreadRows,
  lockLibraryUsageItemsUsedBy,
  lockOwnerMemberships,
  withAggregateLock,
  withAggregateParentBatch,
} from "@/api/lib/db/aggregate-lock";
import { desktopEditMimeTypeForFileType } from "@/api/lib/desktop-edit-file-types";
import {
  consumeInBatches,
  createS3DeletionEffectChunks,
  DESTRUCTIVE_EFFECT_CHUNK_INSERT_BATCH_SIZE,
} from "@/api/lib/destructive-effect-chunks";
import {
  clearCorrespondenceAssignmentsForOffboarding,
  eraseCorrespondenceActorDisplays,
} from "@/api/lib/email/correspondence/offboarding";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createUserFileThumbnailKey } from "@/api/lib/file-key";
import { retireFolioCollabSnapshot } from "@/api/lib/files/folio-collab-snapshot-retirement";
import { unsavedCopyObjectKey } from "@/api/lib/files/unsaved-copy-object-key";
import { createFileKey } from "@/api/lib/files/utils";
import { FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE } from "@/api/lib/folio-collab-mime";
import { LIMITS } from "@/api/lib/limits";
import { removeMcpConnections } from "@/api/lib/mcp-upstream/connection-removal";
import {
  clearMemberAssignments,
  clearPersonalDesktopData,
  endMemberCoworkOnTx,
  memberCleanupBusy,
  tryHoldTaskRecipients,
  tryLockAccountMemberCleanup,
} from "@/api/lib/member-assignment-offboarding";
import type { DeletedAccountLocks } from "@/api/lib/member-assignment-offboarding";
import { pendingUploadS3KeysForDeletion } from "@/api/lib/pending-upload-keys";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";
import { accountDeletionAudit } from "@/api/lib/system-audit/account-deletion";
import { selectTaskRecipients } from "@/api/lib/tasks/assignment-membership";
import { closeRemovedMemberActiveTimer } from "@/api/lib/time-entry-offboarding";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";
import {
  accountRoomClaim,
  aiMemoryHeld,
  chatSubagentRunHeld,
  chatThreadHeld,
  desktopEditHandoffHeld,
  desktopEditSessionHeld,
  fileChatThreadHeld,
  folioCollabRoomHeld,
  holdsLegalHoldFences,
  organizationsWithAccountContent,
  outboundActionHeld,
  pdfSigningSessionHeld,
  pendingUploadHeld,
  skillBlindTestHeld,
  unsavedCopyHeld,
  userFileHeld,
} from "@/api/lib/workspaces/legal-holds/holds";
import type { AccountContentTable } from "@/api/lib/workspaces/legal-holds/holds";

// ── Extracted steps for verifyAndDeleteUser ─────────────────────────────
//
// Each function below is one step of the account-deletion transaction in
// `delete-account.ts`, extracted verbatim (same queries, same order, same
// comments) for readability. They are all called from `verifyAndDeleteUser`
// inside the same `rootDb.transaction(...)` block, in the same order as
// before this extraction.
//
// Steps that delete or clear a user-owned table's reference to `user` also
// declare a `*_TABLES` constant listing the Drizzle tables they cover. These
// constants are combined into `ACCOUNT_DELETION_MANUAL_TABLES` at the
// bottom of this file, which the account-deletion coverage guard
// (`account-deletion-coverage.test.ts`) uses to verify that every table
// with a foreign key to `user` is either DB-cascaded or explicitly handled
// here — see that test for the full explanation.

export const ACCOUNT_DELETION_ERROR_CODE = {
  otpExpired: "account_deletion_otp_expired",
  otpInvalid: "account_deletion_otp_invalid",
  soleOwner: "account_deletion_sole_owner",
} as const;

/**
 * 2. Perform ownership check with SELECT FOR UPDATE locks inside transaction.
 * Fetch all organizations where the user is an owner, locking the member
 * rows to prevent concurrent modifications.
 */
export const assertUserIsNotSoleOrgOwner = async (
  tx: Transaction,
  currentUserId: string,
): Promise<void> => {
  const ownedOrgs = await lockOwnerMemberships(
    tx,
    brandPersistedUserId(currentUserId),
  );

  const ownedOrgIds = ownedOrgs.map((org) => org.orgId);
  const orgIdsWithOtherOwners = new Set(
    ownedOrgIds.length > 0
      ? (
          await tx
            .select({ orgId: member.organizationId })
            .from(member)
            .where(
              and(
                inArray(member.organizationId, ownedOrgIds),
                eq(member.role, "owner"),
                ne(member.userId, currentUserId),
              ),
            )
            .for("update")
        ).map((row) => row.orgId)
      : [],
  );

  const soleOwnedOrg = ownedOrgs.find(
    (org) => !orgIdsWithOtherOwners.has(org.orgId),
  );
  if (soleOwnedOrg) {
    throw new HandlerError({
      code: ACCOUNT_DELETION_ERROR_CODE.soleOwner,
      status: 400,
      message: `Cannot delete account because you are the sole owner of organization "${soleOwnedOrg.orgName}". Please transfer ownership or delete the organization first.`,
    });
  }
};

/**
 * Snapshots the organizations and workspaces this user belongs to, for the
 * account-deletion request record.
 */
export const collectUserOrganizationAndWorkspaceIds = async (
  tx: Transaction,
  currentUserId: string,
) => {
  const organizationIds = (
    await tx
      .select({ organizationId: member.organizationId })
      .from(member)
      .where(eq(member.userId, currentUserId))
  ).map((row) => brandPersistedOrganizationId(row.organizationId));

  const workspaceIds = (
    await tx
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, currentUserId))
  ).map((row) => row.workspaceId);

  return { organizationIds, workspaceIds };
};

export type RevokeAuthCredentialsParams = {
  tx: Transaction;
  currentUserId: SafeId<"user">;
  email: string;
};

const REVOKE_AUTH_CREDENTIALS_TABLES = [
  account,
  session,
  twoFactor,
  invitation,
  apikey,
  organizationSsoDomain,
  organizationSsoPendingMember,
  organizationTrustedIssuer,
  scimIdentityTombstone,
  scimProjectionGrant,
  scimSubject,
  scimUser,
  securityEmailLog,
  ssoProvider,
] as const satisfies readonly PgTable[];

/**
 * 1. Auth credentials, sessions, two-factor secrets, machine API keys, and
 * invitations (auth-schema tables).
 *
 * The `two_factor` FK to `user` is `onDelete: "cascade"`, but account
 * deletion soft-deletes the user row (see `anonymizeDeletedAccountRow`) and
 * never hard-deletes it, so that cascade never fires. The encrypted TOTP
 * secret and backup codes must therefore be purged explicitly here, the same
 * way `session` and `account` are.
 *
 * `apikey` is the same trap and a worse outcome: its FK to `user` is also
 * `cascade`, so a soft-deleted account would leave live machine credentials
 * behind — long-lived, non-interactive, and belonging to someone who believes
 * their account is gone. Deleting by `referenceId` is correct because the
 * plugin is configured with `references: "user"`, so that column holds the
 * owner's user id.
 */
export const revokeAuthCredentialsAndInvitations = async ({
  tx,
  currentUserId,
  email,
}: RevokeAuthCredentialsParams): Promise<void> => {
  await tx.delete(account).where(eq(account.userId, currentUserId));
  await revokeAllUserSessions(tx, currentUserId);
  await tx.delete(twoFactor).where(eq(twoFactor.userId, currentUserId));
  await tx
    .delete(securityEmailLog)
    .where(eq(securityEmailLog.userId, currentUserId));
  await tx.delete(apikey).where(eq(apikey.referenceId, currentUserId));
  // Delete invitations sent by the user, and also invitations sent to the user's email
  await tx.delete(invitation).where(eq(invitation.inviterId, currentUserId));
  await tx.delete(invitation).where(eq(invitation.email, email));
  // An organization's SSO provider outlives the person who registered it;
  // only the attribution is cleared.
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx
    .update(ssoProvider)
    .set({ userId: null })
    .where(eq(ssoProvider.userId, currentUserId));
  // An organization's verified SSO domain outlives the admin who registered it;
  // only the attribution is cleared.
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx
    .update(organizationSsoDomain)
    .set({ createdBy: null })
    .where(eq(organizationSsoDomain.createdBy, currentUserId));
  // A Claude issuer the organization trusts outlives the admin who added it;
  // only the attribution is cleared.
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx
    .update(organizationTrustedIssuer)
    .set({ createdBy: null })
    .where(eq(organizationTrustedIssuer.createdBy, currentUserId));
  // Remove pending SSO membership requests for the deleted user and clear reviewer attribution.
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx
    .delete(organizationSsoPendingMember)
    .where(eq(organizationSsoPendingMember.userId, currentUserId));
  await tx
    .update(organizationSsoPendingMember)
    .set({ reviewedBy: null })
    .where(eq(organizationSsoPendingMember.reviewedBy, currentUserId));
  // Remove SCIM directory records for the soft-deleted user (user FK cascade does not fire on soft-delete).
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx
    .delete(scimProjectionGrant)
    .where(eq(scimProjectionGrant.userId, currentUserId));
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx.delete(scimUser).where(eq(scimUser.userId, currentUserId));
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx.delete(scimSubject).where(eq(scimSubject.userId, currentUserId));
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx
    .delete(scimIdentityTombstone)
    .where(eq(scimIdentityTombstone.userId, currentUserId));
};

const REVOKE_OAUTH_TOKENS_TABLES = [
  mcpWebHandoff,
  oauthAccessToken,
  oauthRefreshToken,
  oauthConsent,
  oauthClient,
] as const satisfies readonly PgTable[];

/**
 * 2. OAuth / Better-Auth token tables (auth-schema).
 */
export const revokeOAuthTokensAndGrants = async (
  tx: Transaction,
  currentUserId: SafeId<"user">,
): Promise<void> => {
  await revokeAllUserOAuthTokens(tx, currentUserId);
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx.delete(mcpWebHandoff).where(eq(mcpWebHandoff.userId, currentUserId));
  await tx.delete(oauthConsent).where(eq(oauthConsent.userId, currentUserId));
  await tx.delete(oauthClient).where(eq(oauthClient.userId, currentUserId));
};

export const DELETE_CONNECTED_CREDENTIALS_TABLES = [
  mcpUserConnections,
  mcpOAuthState,
  sharepointConnections,
  sharepointOAuthState,
  agentRegistration,
  agentDelegation,
] as const satisfies readonly PgTable[];

/**
 * 3. Connected credentials and in-flight OAuth state. These records are
 * removed explicitly because account deletion soft-deletes the user row.
 */
export const deleteConnectedCredentialsAndOAuthState = async (
  tx: Transaction,
  currentUserId: string,
): Promise<void> => {
  await removeMcpConnections(tx, {
    scope: "account",
    userId: brandPersistedUserId(currentUserId),
  });
  await tx.delete(mcpOAuthState).where(eq(mcpOAuthState.userId, currentUserId));
  await tx
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.userId, currentUserId));
  await tx
    .delete(sharepointOAuthState)
    .where(eq(sharepointOAuthState.userId, currentUserId));
  await tx
    .delete(agentRegistration)
    .where(eq(agentRegistration.boundUserId, currentUserId));
  await tx
    .delete(agentDelegation)
    .where(eq(agentDelegation.userId, currentUserId));
};

const END_ORGANIZATION_PRESENCE_TABLES = [
  timeTimers,
  desktopPresence,
] as const satisfies readonly PgTable[];

type EndOrganizationPresenceOptions = {
  tx: Transaction;
  currentUserId: SafeId<"user">;
  organizationIds: readonly SafeId<"organization">[];
};

/**
 * The person's running timer and connected desktops, in every organization
 * they belong to. The timer stops as it does when a member is removed: its
 * time stays with the organization. Runs before the memberships go, which the
 * row policies of both tables are scoped by.
 */
export const endOrganizationPresence = async ({
  tx,
  currentUserId,
  organizationIds,
}: EndOrganizationPresenceOptions): Promise<void> => {
  for (const organizationId of organizationIds.toSorted()) {
    // db-await-in-loop: each organization's rows are reached in its own scope.
    const closed = await closeRemovedMemberActiveTimer({
      cause: "account_deleted",
      organizationId,
      tx,
      userId: currentUserId,
    });
    if (Result.isError(closed)) {
      abortTransaction(closed.error);
    }
    // db-await-in-loop: the row policy shows one organization's presence at a time.
    await runScopedWorkInTransaction({
      tx,
      organizationId,
      userId: currentUserId,
      workspaceScope: {
        type: WORKSPACE_ACCESS_MODE.explicit,
        workspaceIds: [],
      },
      fn: async (scopedTx) => {
        // audit: skip - the account deletion request records this erasure
        await scopedTx
          .delete(desktopPresence)
          .where(
            and(
              eq(desktopPresence.organizationId, organizationId),
              eq(desktopPresence.userId, currentUserId),
            ),
          );
      },
    });
  }
};

const CLEAR_WORKSPACE_LEAD_ROLE_TABLES = [
  workspaces,
] as const satisfies readonly PgTable[];

/**
 * 4. Workspace lead role — membership deletion happens after task handoff.
 */
export const clearWorkspaceLeadRole = async (
  tx: Transaction,
  currentUserId: string,
): Promise<void> => {
  await tx
    .update(workspaces)
    .set({ leadUserId: null })
    .where(eq(workspaces.leadUserId, currentUserId));
};

export type ReassignActiveTaskAssignmentsParams = {
  tx: Transaction;
  currentUserId: SafeId<"user">;
  deletionRequestId: SafeId<"accountDeletionRequest">;
  reassignments:
    | readonly {
        entityId: SafeId<"entity">;
        reassignedUserId: string;
      }[]
    | undefined;
};

/**
 * The user's active task assignments in matters they can still open. Reads one row past
 * `LIMITS.accountDeletionTaskAssignmentsMax` so callers can refuse an
 * over-limit handoff.
 */
const selectActiveTaskAssignments = async (
  db: Pick<Transaction, "select">,
  currentUserId: string,
) =>
  await db
    .select({
      assigneeId: taskAssignees.id,
      entityId: taskAssignees.entityId,
      organizationId: workspaces.organizationId,
      role: taskAssignees.role,
      taskName: entities.name,
      workspaceId: taskAssignees.workspaceId,
      workspaceName: workspaces.name,
    })
    .from(taskAssignees)
    .innerJoin(entities, eq(entities.id, taskAssignees.entityId))
    .innerJoin(workspaces, eq(workspaces.id, taskAssignees.workspaceId))
    .innerJoin(
      member,
      and(
        eq(member.organizationId, workspaces.organizationId),
        eq(member.userId, currentUserId),
      ),
    )
    .where(
      and(
        eq(taskAssignees.userId, currentUserId),
        eq(entities.kind, "task"),
        memberReachesMatterSql(
          { organizationId: member.organizationId, userId: member.userId },
          workspaces.id,
        ),
        or(
          isNull(entities.status),
          inArray(entities.status, ACTIVE_TASK_REASSIGNMENT_STATUSES),
        ),
      ),
    )
    .limit(LIMITS.accountDeletionTaskAssignmentsMax + 1);

/**
 * The user's active tasks and who can take each of them over, for the choice
 * made before the account is deleted.
 */
export const readTaskHandOver = async (
  db: Pick<Transaction, "select">,
  currentUserId: string,
) => {
  const assignments = await selectActiveTaskAssignments(db, currentUserId);
  if (assignments.length > LIMITS.accountDeletionTaskAssignmentsMax) {
    throw new HandlerError({
      code: "account_deletion_task_reassignment_limit_exceeded",
      status: 400,
      message:
        "Too many active task assignments to reassign during account deletion.",
    });
  }
  const tasks = assignments.map((assignment) => ({
    assigneeId: assignment.assigneeId,
    entityId: assignment.entityId,
    role: assignment.role,
    taskName: assignment.taskName,
    workspaceId: assignment.workspaceId,
    workspaceName: assignment.workspaceName,
  }));
  if (tasks.length === 0) {
    return { tasks, members: [] };
  }

  const workspaceIds = [...new Set(tasks.map((task) => task.workspaceId))];
  const someoneElse = ne(member.userId, currentUserId);
  const onTeam = exists(
    db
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
  const team = await selectTaskRecipients(db, {
    workspaceIds,
    where: and(someoneElse, onTeam),
    limit: candidatesMax + 1,
  });
  if (team.length > candidatesMax) {
    throw new HandlerError({
      code: "account_deletion_task_reassignment_limit_exceeded",
      status: 400,
      message:
        "Too many workspace members to load for account deletion task reassignment.",
    });
  }
  // People who reach a matter by role fill the room the teams leave: a matter
  // open to a large firm must not stop anyone deleting an account.
  const byRole = await selectTaskRecipients(db, {
    workspaceIds,
    where: and(someoneElse, not(onTeam)),
    limit: candidatesMax - team.length,
  });
  return { tasks, members: [...team, ...byRole] };
};

const REASSIGN_ACTIVE_TASKS_TABLES = [
  correspondence,
  correspondenceFilers,
  correspondenceAllowedSenders,
  taskAssignees,
  contacts,
  workObligations,
  member,
  workspaceMembers,
] as const satisfies readonly PgTable[];

/**
 * 5. Requested active-task handoffs are applied; remaining assignments are
 * cleared. Task rows and former-assignee audit history remain.
 *
 * Also drops the user's `member` and `workspaceMembers` rows — membership
 * deletion happens after task handoff (see step 4's comment).
 *
 * Returns the number of task assignments that were reassigned, for the
 * account-deletion request record.
 */
export const reassignActiveTaskAssignmentsAndDropMemberships = async ({
  tx,
  currentUserId,
  deletionRequestId,
  reassignments,
}: ReassignActiveTaskAssignmentsParams): Promise<number> => {
  let taskReassignmentCount = 0;
  const obligationOwnerByEntityId = new Map<string, string>();

  const reassignmentItems = [...arrayOrEmpty(reassignments)];
  // Organization membership -> affected matters (try) -> matter membership ->
  // obligation/entity. Re-entrant when the caller already holds the prefix.
  await tryLockAccountMemberCleanup(tx, currentUserId);

  const currentTaskAssignments = await selectActiveTaskAssignments(
    tx,
    currentUserId,
  );

  if (
    currentTaskAssignments.length > LIMITS.accountDeletionTaskAssignmentsMax
  ) {
    throw new HandlerError({
      code: "account_deletion_task_reassignment_limit_exceeded",
      status: 400,
      message:
        "Too many active task assignments to reassign during account deletion.",
    });
  }

  if (currentTaskAssignments.length > 0) {
    const reassignmentTargets = buildAccountDeletionTaskReassignmentTargets({
      currentTaskAssignments,
      currentUserId,
      reassignments: reassignmentItems,
    });
    const reassignmentUserIds = reassignmentTargets.map(
      (target) => target.reassignedUserId,
    );

    const taskWorkspaceIds = currentTaskAssignments.map(
      (assignment) => assignment.workspaceId,
    );
    const recipientKeys = new Set<string>();
    if (reassignmentUserIds.length > 0) {
      await tryHoldTaskRecipients({
        tx,
        organizationIds: [
          ...new Set(currentTaskAssignments.map((row) => row.organizationId)),
        ],
        userIds: [...new Set(reassignmentUserIds)],
      });
      const recipients = await selectTaskRecipients(tx, {
        workspaceIds: [...new Set(taskWorkspaceIds)],
        where: inArray(member.userId, reassignmentUserIds),
        limit: currentTaskAssignments.length * reassignmentUserIds.length,
      });
      for (const { userId, workspaceId } of recipients) {
        recipientKeys.add(`${workspaceId}:${userId}`);
      }
    }
    const existingReassignmentKeys = new Set(
      (
        await tx
          .select({
            entityId: taskAssignees.entityId,
            userId: taskAssignees.userId,
          })
          .from(taskAssignees)
          .where(
            and(
              inArray(
                taskAssignees.entityId,
                currentTaskAssignments.map((assignment) => assignment.entityId),
              ),
              inArray(taskAssignees.userId, reassignmentUserIds),
            ),
          )
      ).map((row) => `${row.entityId}:${row.userId}`),
    );

    const updates = validateAccountDeletionTaskReassignmentTargets({
      existingReassignmentKeys,
      targets: reassignmentTargets,
      recipientKeys,
    });
    for (const update of updates) {
      obligationOwnerByEntityId.set(update.entityId, update.reassignedUserId);
    }
    const assignmentByEntityId = new Map(
      currentTaskAssignments.map((assignment) => [
        assignment.entityId,
        assignment,
      ]),
    );

    if (updates.length > 0) {
      await tx
        .update(taskAssignees)
        .set({
          userId: sqlCaseFragment({
            branches: updates.map(
              (item) =>
                sql`WHEN ${eq(taskAssignees.entityId, item.entityId)} THEN ${item.reassignedUserId}::text`,
            ),
            fallback: sql`${taskAssignees.userId}`,
          }),
        })
        .where(
          and(
            inArray(
              taskAssignees.entityId,
              updates.map((item) => item.entityId),
            ),
            eq(taskAssignees.userId, currentUserId),
          ),
        );
    }
    await recordAccountDeletionAuditEvents(
      tx,
      currentUserId,
      updates.map((item) => {
        const assignment = assignmentByEntityId.get(item.entityId);
        if (!assignment) {
          throw new HandlerError({
            status: 500,
            message: "Task reassignment source not found.",
          });
        }

        return {
          organizationId: assignment.organizationId,
          event: {
            action: AUDIT_ACTION.UPDATE,
            changes: {
              assigneeUserId: {
                new: item.reassignedUserId,
                old: currentUserId,
              },
            },
            metadata: {
              accountDeletionRequestId: deletionRequestId,
              change: "assignee-reassigned",
              fromUserId: currentUserId,
              kind: "task",
              reason: "account-deletion",
              toUserId: item.reassignedUserId,
            },
            resourceId: item.entityId,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
            workspaceId: assignment.workspaceId,
          },
        };
      }),
    );
    taskReassignmentCount = updates.length;
  }

  const ownedMutableWork = await tx
    .select({
      entityId: workObligations.entityId,
      organizationId: workspaces.organizationId,
      status: workObligations.status,
      workspaceId: workObligations.workspaceId,
    })
    .from(workObligations)
    .innerJoin(workspaces, eq(workspaces.id, workObligations.workspaceId))
    .where(
      and(
        eq(workObligations.ownerUserId, currentUserId),
        inArray(workObligations.status, [
          WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
          WORK_OBLIGATION_STATUS.ACTIVE,
        ]),
      ),
    )
    .limit(LIMITS.accountDeletionTaskAssignmentsMax + 1)
    .for("update", { of: workObligations });

  if (ownedMutableWork.length > LIMITS.accountDeletionTaskAssignmentsMax) {
    throw new HandlerError({
      code: "account_deletion_task_reassignment_limit_exceeded",
      status: 400,
      message:
        "Too many active work obligations to reassign during account deletion.",
    });
  }

  if (ownedMutableWork.length > 0) {
    const now = new Date();
    const transitions = ownedMutableWork.map((work) => {
      const nextOwnerUserId =
        obligationOwnerByEntityId.get(work.entityId) ?? null;
      return {
        entityId: work.entityId,
        nextOwnerUserId,
        nextStatus:
          nextOwnerUserId === null
            ? WORK_OBLIGATION_STATUS.UNASSIGNED
            : WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
      };
    });
    await tx
      .update(workObligations)
      .set({
        ownerUserId: sqlCaseFragment({
          branches: transitions.map(
            ({ entityId, nextOwnerUserId }) =>
              sql`WHEN ${eq(workObligations.entityId, entityId)} THEN ${nextOwnerUserId}::text`,
          ),
          fallback: sql`${workObligations.ownerUserId}`,
        }),
        status: sqlCaseFragment({
          branches: transitions.map(
            ({ entityId, nextStatus }) =>
              sql`WHEN ${eq(workObligations.entityId, entityId)} THEN ${nextStatus}::text`,
          ),
          fallback: sql`${workObligations.status}`,
        }),
        acknowledgedAt: null,
        acknowledgedByUserId: null,
        updatedAt: now,
      })
      .where(
        and(
          inArray(
            workObligations.entityId,
            ownedMutableWork.map((work) => work.entityId),
          ),
          inArray(
            workObligations.workspaceId,
            ownedMutableWork.map((work) => work.workspaceId),
          ),
          eq(workObligations.ownerUserId, currentUserId),
          inArray(workObligations.status, [
            WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
            WORK_OBLIGATION_STATUS.ACTIVE,
          ]),
        ),
      );

    await tx.insert(workObligationEvents).values(
      ownedMutableWork.map((work) => ({
        id: createSafeId<"workObligationEvent">(),
        workspaceId: work.workspaceId,
        obligationEntityId: work.entityId,
        actorUserId: currentUserId,
        type: WORK_OBLIGATION_EVENT_TYPE.DELEGATED,
        details: {
          type: "ownership_changed" as const,
          previousOwnerUserId: currentUserId,
          nextOwnerUserId: obligationOwnerByEntityId.get(work.entityId) ?? null,
          cause: "account_deletion" as const,
        },
        occurredAt: now,
      })),
    );
    await recordAccountDeletionAuditEvents(
      tx,
      currentUserId,
      ownedMutableWork.map((work) => {
        const nextOwnerUserId =
          obligationOwnerByEntityId.get(work.entityId) ?? null;
        const nextStatus =
          nextOwnerUserId === null
            ? WORK_OBLIGATION_STATUS.UNASSIGNED
            : WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT;
        return {
          organizationId: work.organizationId,
          event: {
            action: AUDIT_ACTION.UPDATE,
            changes: {
              ownerUserId: { old: currentUserId, new: nextOwnerUserId },
              ...(work.status === nextStatus
                ? {}
                : { status: { old: work.status, new: nextStatus } }),
            },
            metadata: {
              accountDeletionRequestId: deletionRequestId,
              cause: "account-deletion",
              fromUserId: currentUserId,
              toUserId: nextOwnerUserId,
            },
            resourceId: work.entityId,
            resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
            workspaceId: work.workspaceId,
          },
        };
      }),
    );
  }

  await clearMemberAssignments({
    tx,
    scope: { type: "account" },
    userId: brandPersistedUserId(currentUserId),
    actor: { type: "user", userId: brandPersistedUserId(currentUserId) },
  });

  // Account deletion anonymizes the user row, so the assignee FK's SET NULL
  // never fires. Historical filer and approver references remain intact.
  await clearCorrespondenceAssignmentsForOffboarding({
    tx,
    userId: currentUserId,
    scope: { type: "account" },
  });
  await eraseCorrespondenceActorDisplays({ tx, userId: currentUserId });

  await tx.delete(member).where(eq(member.userId, currentUserId));
  await tx
    .delete(workspaceMembers)
    .where(eq(workspaceMembers.userId, currentUserId));

  return taskReassignmentCount;
};

type AccountDeletionAuditEnvelope = {
  organizationId: SafeId<"organization">;
  event: AuditEvent;
};

const recordAccountDeletionAuditEvents = async (
  tx: Transaction,
  userId: SafeId<"user">,
  envelopes: readonly AccountDeletionAuditEnvelope[],
): Promise<void> => {
  const eventsByOrganization = new Map<SafeId<"organization">, AuditEvent[]>();
  for (const { organizationId, event } of envelopes) {
    const events = eventsByOrganization.get(organizationId);
    if (events) {
      events.push(event);
    } else {
      eventsByOrganization.set(organizationId, [event]);
    }
  }

  for (const [organizationId, events] of eventsByOrganization) {
    const recordAuditEvent = createBackgroundAuditRecorder({
      execution: {
        performer: {
          id: "account-deletion",
          name: "Account deletion",
          type: "service",
        },
        trigger: { source: "account-deletion", type: "system" },
      },
      organizationId,
      workspaceId: null,
      userId,
    });
    // db-await-in-loop: each organization's events already insert in one statement per org-bound recorder
    await recordAuditEvent(tx, events);
  }
};

/**
 * A step changes matter content only where the erasure holds the hold fence:
 * there, no hold is placed between the change and the commit. The statement's
 * own `...Held` condition keeps what a hold already retains.
 */
const requireFencedRows = (
  tx: Transaction,
  rows: readonly { organizationId: SafeId<"organization"> }[],
): void => {
  if (
    !holdsLegalHoldFences({
      tx,
      organizationIds: rows.map((row) => row.organizationId),
    })
  ) {
    abortTransaction(memberCleanupBusy());
  }
};

/** The rows a delete returns. A select does not fit: it has no `returning`. */
type DeletedRows<
  TTable extends PgTable,
  TRow extends Record<string, unknown>,
> = PromiseLike<TRow[]> & {
  readonly _: { readonly returning: TRow; readonly table: TTable };
};

/** Whether every row of the table is a chat or belongs to one. */
export type IsOfChat<TTable extends PgTable> = true extends {
  [K in keyof TTable["_"]["columns"]]: [
    TTable["_"]["columns"][K]["_"]["data"],
  ] extends [SafeId<"chatThread">]
    ? TTable["_"]["columns"][K]["_"]["notNull"]
    : false;
}[keyof TTable["_"]["columns"]]
  ? true
  : false;

type HoldGovernedRowsOptions<
  TTable extends PgTable,
  TRow extends { organizationId: SafeId<"organization"> },
> = {
  tx: Transaction;
  /**
   * The chat whose hold retains the row. The table decides: one whose rows
   * are chats, or each belong to one, has to name it, and no other can.
   */
  chatOf: IsOfChat<TTable> extends true
    ? (row: TRow) => SafeId<"chatThread">
    : null;
  /** The matter the row was in, by the same rule; null for a row in none. */
  matterOf: IsOfChat<TTable> extends true
    ? null
    : (row: TRow) => SafeId<"workspace"> | null;
  swept: DeletedAccountLocks | undefined;
};

/**
 * Refuses for a retry a write of the sweep in a matter it does not hold: the
 * row was moved there after the sweep read which matters to lock.
 */
const requireSweptMatters = (
  swept: DeletedAccountLocks | undefined,
  matterIds: readonly (SafeId<"workspace"> | null)[],
): void => {
  if (
    swept !== undefined &&
    !matterIds.every((id) => id === null || swept.matterIds.has(id))
  ) {
    abortTransaction(memberCleanupBusy());
  }
};

/** A table whose rows the sweep after a release finds again. */
type AccountContentPgTable = PgTable & {
  readonly _: { readonly name: AccountContentTable };
};

/**
 * Runs a delete a legal hold governs, and refuses it for a retry unless the
 * erasure held what makes its `...Held` condition final: the hold fence of
 * each deleted row's organization, and the row of the chat a hold would
 * retain it through. The sweep must also hold the matter each row was in.
 * Every such delete goes through this (the census in
 * `deletion-paths.census.test.ts`).
 */
const holdGovernedRows = async <
  TTable extends AccountContentPgTable,
  TRow extends { organizationId: SafeId<"organization"> },
>(
  deleted: DeletedRows<TTable, TRow>,
  { tx, chatOf, matterOf, swept }: HoldGovernedRowsOptions<TTable, TRow>,
): Promise<TRow[]> => {
  const rows = await deleted;
  requireFencedRows(tx, rows);
  if (chatOf !== null && !holdsChatThreadRows(tx, rows.map(chatOf))) {
    abortTransaction(memberCleanupBusy());
  }
  if (matterOf !== null) {
    requireSweptMatters(swept, rows.map(matterOf));
  }
  return rows;
};

/** The organization of a row's matter, as a column of a delete's result. */
const matterOrganizationId = (workspaceId: AnyPgColumn) =>
  sql`(SELECT ${workspaces.organizationId} FROM ${workspaces} WHERE ${eq(workspaces.id, workspaceId)})`.mapWith(
    workspaces.organizationId,
  );

type AccountStepOptions = {
  tx: Transaction;
  currentUserId: string;
  /**
   * What the sweep that finishes an earlier deletion holds: only this
   * organization's rows go, and only out of these matters. Left out, every
   * organization's do.
   */
  swept?: DeletedAccountLocks | undefined;
  /** Whom the audit events of a step name, when that is not the person. */
  actor?: ErasureActor | undefined;
};

/** Who an erasure's audit events name, and what set it off. */
export type ErasureActor = {
  userId: string;
  execution: AuditExecutionContext;
};

const inOrganization = (
  column: AnyPgColumn,
  swept: DeletedAccountLocks | undefined,
) => (swept === undefined ? undefined : eq(column, swept.organizationId));

/** `inOrganization` for a row that names its matter only. */
const matterInOrganization = (
  tx: Transaction,
  workspaceId: AnyPgColumn,
  swept: DeletedAccountLocks | undefined,
) =>
  swept === undefined
    ? undefined
    : inArray(
        workspaceId,
        tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.organizationId, swept.organizationId)),
      );

type AccountObjectStepOptions = AccountStepOptions & {
  s3KeysToDelete: string[];
};

const RELEASE_FOLIO_COLLAB_SEED_CLAIMS_TABLES = [
  folioCollabRooms,
] as const satisfies readonly PgTable[];

/**
 * Release this user's in-flight seed claims and answer how many. Completed
 * rooms remain workspace-owned; pending seed snapshots are retired
 * with their claim. The generation bump fences uploads already in flight.
 */
export const releaseFolioCollabSeedClaims = async ({
  tx,
  currentUserId,
  swept,
  actor,
}: AccountStepOptions): Promise<number> => {
  const claimed = accountRoomClaim(brandPersistedUserId(currentUserId));
  const readClaims = async (candidateIds?: SafeId<"folioCollabRoom">[]) =>
    (
      await tx
        .select({
          generation: folioCollabRooms.generation,
          id: folioCollabRooms.id,
          organizationId: workspaces.organizationId,
          workspaceId: folioCollabRooms.workspaceId,
          snapshotFileId: folioCollabRooms.yjsSnapshotFileId,
          snapshotUpdatedAt: folioCollabRooms.yjsSnapshotUpdatedAt,
        })
        .from(folioCollabRooms)
        .innerJoin(workspaces, eq(workspaces.id, folioCollabRooms.workspaceId))
        .where(
          allOf([
            claimed,
            not(folioCollabRoomHeld),
            ...(swept === undefined
              ? []
              : [eq(workspaces.organizationId, swept.organizationId)]),
            ...(candidateIds === undefined
              ? []
              : [inArray(folioCollabRooms.id, candidateIds)]),
          ]),
        )
    ).map((claim) => ({
      ...claim,
      organizationId: brandPersistedOrganizationId(claim.organizationId),
      workspaceId: brandPersistedWorkspaceId(claim.workspaceId),
    }));
  const candidates = await readClaims();
  // Ahead of the matters' locks below, which wait.
  requireSweptMatters(
    swept,
    candidates.map((claim) => claim.workspaceId),
  );
  await withAggregateParentBatch({
    tx,
    organizationIds: [],
    workspaceIds: candidates.map((claim) => claim.workspaceId),
    mode: "update",
  });
  for (const claim of candidates.toSorted((left, right) =>
    compareCodeUnit(left.id, right.id),
  )) {
    // db-await-in-loop: registered room locks acquire in global primary-key order.
    const room = await withAggregateLock({
      aggregate: "folioCollabRoom",
      id: { id: claim.id, workspaceId: claim.workspaceId },
      mode: "update",
      tx,
    });
    // Moved or gone since the read: a held room is in a matter locked above.
    if (room.status === "missing") {
      abortTransaction(memberCleanupBusy());
    }
  }
  const claims =
    candidates.length === 0
      ? []
      : await readClaims(candidates.map(({ id }) => id));
  requireFencedRows(tx, claims);
  if (claims.length === 0) {
    return 0;
  }

  const claimsByOrganization = new Map<
    SafeId<"organization">,
    (typeof claims)[number][]
  >();
  for (const claim of claims) {
    const { organizationId } = claim;
    const group = claimsByOrganization.get(organizationId);
    if (group) {
      group.push(claim);
    } else {
      claimsByOrganization.set(organizationId, [claim]);
    }
  }
  for (const [organizationId, organizationClaims] of claimsByOrganization) {
    // db-await-in-loop: each organization has a separate application-role tenant scope.
    await runScopedWorkInTransaction({
      tx,
      organizationId,
      userId: brandPersistedUserId(currentUserId),
      workspaceScope: {
        type: WORKSPACE_ACCESS_MODE.explicit,
        workspaceIds: organizationClaims.map((claim) => claim.workspaceId),
      },
      fn: async (scopedTx) => {
        await consumeInBatches({
          items: organizationClaims,
          batchSize: DESTRUCTIVE_EFFECT_CHUNK_INSERT_BATCH_SIZE,
          consume: async (claimBatch) => {
            await scopedTx
              .update(folioCollabRooms)
              .set({
                generation: sql`${folioCollabRooms.generation} + 1`,
                seedClaimedAt: null,
                seedClaimedBy: null,
                seedState: "empty",
                seededAt: null,
                ...retireFolioCollabSnapshot({
                  state: "pending-seed",
                  now: new Date(),
                  snapshotFileId: sqlCaseFragment({
                    branches: claimBatch.map(
                      ({ id }) =>
                        sql`WHEN ${eq(folioCollabRooms.id, id)} THEN ${createSafeId<"userFile">()}::uuid`,
                    ),
                    fallback: sql`${folioCollabRooms.yjsSnapshotFileId}`,
                  }),
                }),
              })
              .where(
                and(
                  inArray(
                    folioCollabRooms.id,
                    claimBatch.map(({ id }) => id),
                  ),
                  inArray(
                    folioCollabRooms.workspaceId,
                    claimBatch.map((claim) => claim.workspaceId),
                  ),
                  claimed,
                ),
              );
            const retiredSnapshots = claimBatch.flatMap((claim) =>
              claim.snapshotUpdatedAt === null
                ? []
                : [
                    {
                      id: createSafeId<"pendingUpload">(),
                      organizationId,
                      workspaceId: claim.workspaceId,
                      objectKey: createFileKey({
                        fileId: claim.snapshotFileId,
                        mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
                        organizationId,
                        workspaceId: claim.workspaceId,
                      }),
                      status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
                      nextAttemptAt: new Date(
                        Temporal.Now.instant().epochMilliseconds +
                          BUFFER_INTENT_STALE_MS,
                      ),
                    },
                  ],
            );
            if (retiredSnapshots.length > 0) {
              await scopedTx
                .insert(bufferObjectCleanupIntents)
                .values(retiredSnapshots);
            }
            const recordAuditEvent = createBackgroundAuditRecorder({
              organizationId,
              workspaceId: null,
              userId: brandPersistedUserId(currentUserId),
              execution: {
                performer: {
                  id: "account-deletion",
                  name: "Account deletion",
                  type: "service",
                },
                trigger: { source: "account-deletion", type: "system" },
              },
              ...actor,
            });
            await recordAuditEvent(
              scopedTx,
              claimBatch.map((claim) => ({
                action: AUDIT_ACTION.UPDATE,
                changes: {
                  generation: {
                    old: claim.generation,
                    new: claim.generation + 1,
                  },
                  seedState: { old: "claimed", new: "empty" },
                },
                metadata: {
                  reason: "seed_claim_released_on_account_deletion",
                },
                resourceId: claim.id,
                resourceType: AUDIT_RESOURCE_TYPE.FOLIO_COLLAB_ROOM,
                workspaceId: claim.workspaceId,
              })),
            );
          },
        });
      },
    });
  }
  return claims.length;
};

const RESET_FOLIO_COLLAB_USER_STATE_TABLES = [
  folioCollabRoomTokens,
] as const satisfies readonly PgTable[];

/** End this user's part in every room: their claims, then their tokens. */
export const resetFolioCollabUserState = async ({
  tx,
  currentUserId,
}: Pick<AccountStepOptions, "tx" | "currentUserId">): Promise<void> => {
  await releaseFolioCollabSeedClaims({ tx, currentUserId });
  await tx
    .delete(folioCollabRoomTokens)
    .where(eq(folioCollabRoomTokens.userId, currentUserId));
};

type QueueDeletedObjectsOptions<TRow extends Record<string, unknown>> = {
  /** Every object a deleted row names; null for one with no key. */
  keysOf: (row: TRow) => readonly (string | null)[];
  s3KeysToDelete: string[];
};

/**
 * Queue the stored objects of the rows a delete removes, from what that
 * delete itself returns: a row written between a separate read and the delete
 * would go without its objects. Every step here that frees objects queues
 * them through this.
 */
const queueDeletedObjects = async <TRow extends Record<string, unknown>>(
  deleted: DeletedRows<PgTable, TRow> | Promise<TRow[]>,
  { keysOf, s3KeysToDelete }: QueueDeletedObjectsOptions<TRow>,
): Promise<TRow[]> => {
  const rows = await deleted;
  pushEach(
    s3KeysToDelete,
    rows.flatMap(keysOf).filter((key) => key !== null),
  );
  return rows;
};

const deletePrivateDocumentCopies = async ({
  tx,
  currentUserId,
  swept,
  s3KeysToDelete,
}: AccountObjectStepOptions): Promise<number> => {
  const copies = await queueDeletedObjects(
    holdGovernedRows(
      // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
      tx
        .delete(unsavedDocumentCopies)
        .where(
          and(
            eq(unsavedDocumentCopies.createdBy, currentUserId),
            matterInOrganization(tx, unsavedDocumentCopies.workspaceId, swept),
            not(unsavedCopyHeld),
          ),
        )
        .returning({
          organizationId: matterOrganizationId(
            unsavedDocumentCopies.workspaceId,
          ),
          workspaceId: unsavedDocumentCopies.workspaceId,
          fileId: unsavedDocumentCopies.fileId,
          format: unsavedDocumentCopies.format,
        }),
      { tx, swept, chatOf: null, matterOf: (row) => row.workspaceId },
    ),
    { s3KeysToDelete, keysOf: (row) => [unsavedCopyObjectKey(row)] },
  );
  return copies.length;
};

const DELETE_DESKTOP_EDIT_SESSIONS_TABLES = [
  unsavedDocumentCopies,
  desktopEditSessions,
  desktopEditHandoffs,
] as const satisfies readonly PgTable[];

/**
 * 6. Private drafts, kept copies and handoffs (cascade on createdBy → user.id).
 */
export const deleteDesktopEditSessionsAndHandoffs = async ({
  tx,
  currentUserId,
  swept,
  s3KeysToDelete,
}: AccountObjectStepOptions): Promise<number> => {
  const copies = await deletePrivateDocumentCopies({
    tx,
    currentUserId,
    swept,
    s3KeysToDelete,
  });
  const ownHandoffs = allOf([
    eq(desktopEditHandoffs.createdBy, currentUserId),
    matterInOrganization(tx, desktopEditHandoffs.workspaceId, swept),
  ]);
  const handoffs = await holdGovernedRows(
    tx
      .delete(desktopEditHandoffs)
      .where(and(ownHandoffs, not(desktopEditHandoffHeld)))
      .returning({
        organizationId: matterOrganizationId(desktopEditHandoffs.workspaceId),
        workspaceId: desktopEditHandoffs.workspaceId,
      }),
    { tx, swept, chatOf: null, matterOf: (row) => row.workspaceId },
  );
  // The deletion expired what a hold retains; the sweep leaves it as it is.
  if (swept === undefined) {
    await expireDesktopEditHandoffs(tx, ownHandoffs);
  }
  const sessions = await queueDeletedObjects(
    holdGovernedRows(
      tx
        .delete(desktopEditSessions)
        .where(
          and(
            eq(desktopEditSessions.createdBy, currentUserId),
            matterInOrganization(tx, desktopEditSessions.workspaceId, swept),
            not(desktopEditSessionHeld),
          ),
        )
        .returning({
          checkpointFileId: desktopEditSessions.checkpointFileId,
          fileType: desktopEditSessions.fileType,
          // An expired session's row no longer names its checkpoint, but the
          // object is kept for the retention period.
          hasCheckpoint: sql<boolean>`COALESCE(${or(
            isNotNull(desktopEditSessions.checkpointUpdatedAt),
            sql`${desktopEditSessions.closedAt} > now() - (${UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS} * interval '1 millisecond')`,
          )}, false)`,
          organizationId: matterOrganizationId(desktopEditSessions.workspaceId),
          workspaceId: desktopEditSessions.workspaceId,
        }),
      { tx, swept, chatOf: null, matterOf: (row) => row.workspaceId },
    ),
    {
      s3KeysToDelete,
      keysOf: (row) =>
        row.hasCheckpoint
          ? [
              createFileKey({
                fileId: row.checkpointFileId,
                mimeType: desktopEditMimeTypeForFileType(row.fileType),
                organizationId: brandPersistedOrganizationId(
                  row.organizationId,
                ),
                workspaceId: brandPersistedWorkspaceId(row.workspaceId),
              }),
            ]
          : [],
    },
  );
  return copies + handoffs.length + sessions.length;
};

const DELETE_PDF_SIGNING_SESSIONS_TABLES = [
  pdfSigningSessions,
] as const satisfies readonly PgTable[];

/**
 * 7. PDF signing exchanges (cascade on createdBy → user.id, which never
 * fires because the user row is soft-deleted).
 *
 * These rows hold the signer's certificate, so they are personal data rather
 * than a workflow trace: they are deleted outright instead of anonymized.
 * Nothing of theirs lives in object storage. A session a legal hold retains
 * stays with its tokens expired, as it does when a member leaves.
 */
export const deletePdfSigningSessions = async ({
  tx,
  currentUserId,
  swept,
}: AccountStepOptions): Promise<number> => {
  const sessions = await holdGovernedRows(
    tx
      .delete(pdfSigningSessions)
      .where(
        and(
          eq(pdfSigningSessions.createdBy, currentUserId),
          matterInOrganization(tx, pdfSigningSessions.workspaceId, swept),
          not(pdfSigningSessionHeld),
        ),
      )
      .returning({
        organizationId: matterOrganizationId(pdfSigningSessions.workspaceId),
        workspaceId: pdfSigningSessions.workspaceId,
      }),
    { tx, swept, chatOf: null, matterOf: (row) => row.workspaceId },
  );
  return sessions.length;
};

const DELETE_PENDING_UPLOADS_TABLES = [
  pendingUploads,
] as const satisfies readonly PgTable[];

/**
 * 8. Pending (in-flight) S3 uploads.
 */
export const deletePendingUploads = async ({
  tx,
  currentUserId,
  swept,
  s3KeysToDelete,
}: AccountObjectStepOptions): Promise<number> => {
  // A live writer's later finalize finds no row and routes through its own
  // exact-key cleanup.
  const uploads = await queueDeletedObjects(
    holdGovernedRows(
      tx
        .delete(pendingUploads)
        .where(
          and(
            eq(pendingUploads.userId, currentUserId),
            inOrganization(pendingUploads.organizationId, swept),
            not(pendingUploadHeld),
          ),
        )
        .returning({
          declaredMime: pendingUploads.declaredMime,
          id: pendingUploads.id,
          organizationId: pendingUploads.organizationId,
          purpose: pendingUploads.purpose,
          purposeData: pendingUploads.purposeData,
          status: pendingUploads.status,
          workspaceId: pendingUploads.workspaceId,
        }),
      { tx, swept, chatOf: null, matterOf: (row) => row.workspaceId },
    ),
    {
      s3KeysToDelete,
      // A finalized upload's object belongs to the document it became.
      keysOf: (row) =>
        row.status === "finalized" ? [] : pendingUploadS3KeysForDeletion(row),
    },
  );
  await preserveBufferObjectCleanupIntents(
    tx,
    uploads.filter(
      ({ status }) => status === "scanning" || status === "failed",
    ),
  );
  return uploads.length;
};

export type DeleteFileComparisonUploadsParams = {
  tx: Transaction;
  currentUserId: string;
  s3KeysToDelete: string[];
};

const DELETE_FILE_COMPARISON_UPLOADS_TABLES = [
  fileComparisonUploads,
] as const satisfies readonly PgTable[];

/**
 * 8b. Short-lived comparison staging. Every row names exactly one object, and
 * nothing else can name it once the row is gone, so the keys are collected
 * before the delete rather than left to the expiry sweep.
 */
export const deleteFileComparisonUploads = async ({
  tx,
  currentUserId,
  s3KeysToDelete,
}: DeleteFileComparisonUploadsParams): Promise<void> => {
  await queueDeletedObjects(
    tx
      .delete(fileComparisonUploads)
      .where(eq(fileComparisonUploads.userId, currentUserId))
      .returning({
        id: fileComparisonUploads.id,
        organizationId: fileComparisonUploads.organizationId,
      }),
    {
      s3KeysToDelete,
      keysOf: (row) => [
        fileComparisonObjectKey({
          organizationId: row.organizationId,
          uploadId: row.id,
        }),
      ],
    },
  );
};

const DELETE_ACCOUNT_EXPORTS_TABLES = [
  accountExports,
] as const satisfies readonly PgTable[];

const DELETE_USER_FILES_TABLES = [
  userFiles,
] as const satisfies readonly PgTable[];

/**
 * The files of the member's own threads, whoever uploaded them, and those the
 * member uploaded to other threads: a union, so each side reads its index.
 */
const accountUserFileIds = ({
  tx,
  currentUserId,
  swept,
}: AccountStepOptions) => {
  const filesOf = (ownership: SQL) =>
    tx
      .select({ id: userFiles.id })
      .from(userFiles)
      .innerJoin(chatThreads, eq(chatThreads.id, userFiles.threadId))
      .where(and(ownership, inOrganization(chatThreads.organizationId, swept)));
  return filesOf(eq(chatThreads.userId, currentUserId)).union(
    filesOf(eq(userFiles.userId, currentUserId)),
  );
};

/**
 * The account's data exports. Answers when the storage they name may be
 * reclaimed, or `null` when none is left.
 */
export const deleteAccountExports = async ({
  tx,
  currentUserId,
  s3KeysToDelete,
}: {
  tx: Transaction;
  currentUserId: SafeId<"user">;
  s3KeysToDelete: string[];
}): Promise<Date | null> => {
  // audit: skip - The enclosing account-deletion request records file and export erasure in this transaction.
  // The account lock held by erasure fences claims and completion. Reclaimed
  // ledger rows hold no object keys and leave without a result set.
  await tx
    .delete(accountExports)
    .where(
      and(
        eq(accountExports.userId, currentUserId),
        sql`jsonb_array_length(${accountExports.attemptObjectKeys}) = 0`,
      ),
    );
  // Rows that still name attempted objects are bounded by the request budget
  // over one reclamation window; their keys join the durable cleanup request.
  // Claims cannot outlive their absolute lease, so reclamation waits until
  // every possible publication has stopped, storage cancellation included.
  const exportObjects = await queueDeletedObjects(
    tx
      .delete(accountExports)
      .where(eq(accountExports.userId, currentUserId))
      .returning({
        keys: accountExports.attemptObjectKeys,
        notBefore:
          sql`clock_timestamp() + (${ACCOUNT_EXPORT_LIMITS.leaseMs + ACCOUNT_EXPORT_LIMITS.publicationCancellationMarginMs} * INTERVAL '1 millisecond')`.mapWith(
            accountExports.createdAt,
          ),
      }),
    {
      s3KeysToDelete,
      keysOf: ({ keys }) => keys,
    },
  );
  return exportObjects.at(0)?.notBefore ?? null;
};

/**
 * 9. User files (S3 uploads) — must delete userFiles before chatThreads
 * because userFiles.threadId has onDelete: "restrict" reference to
 * chatThreads.id. A file uploaded to one of those threads after this step
 * refuses the thread's deletion, which rolls the whole erasure back.
 */
export const deleteUserFiles = async ({
  tx,
  currentUserId,
  swept,
  s3KeysToDelete,
}: AccountObjectStepOptions): Promise<number> => {
  // audit: skip - the account deletion request records this erasure
  const files = await queueDeletedObjects(
    holdGovernedRows(
      tx
        .delete(userFiles)
        .where(
          and(
            inArray(
              userFiles.id,
              accountUserFileIds({ tx, currentUserId, swept }),
            ),
            not(userFileHeld),
          ),
        )
        .returning({
          s3Key: userFiles.s3Key,
          threadId: userFiles.threadId,
          thumbnailFileId: userFiles.thumbnailFileId,
          organizationId:
            sql`(SELECT ${chatThreads.organizationId} FROM ${chatThreads} WHERE ${eq(chatThreads.id, userFiles.threadId)})`.mapWith(
              chatThreads.organizationId,
            ),
          userId: userFiles.userId,
        }),
      { tx, swept, chatOf: (file) => file.threadId, matterOf: null },
    ),
    {
      s3KeysToDelete,
      keysOf: (file) =>
        file.thumbnailFileId
          ? [
              file.s3Key,
              createUserFileThumbnailKey({
                sourceKey: file.s3Key,
                thumbnailFileId: file.thumbnailFileId,
                organizationId: brandPersistedOrganizationId(
                  file.organizationId,
                ),
                uploaderUserId: brandPersistedUserId(file.userId),
              }),
            ]
          : [file.s3Key],
    },
  );
  return files.length;
};

const DELETE_CHAT_THREADS_TABLES = [
  fileChatThreads,
  outboundActions,
  chatSubagentRuns,
  chatThreads,
] as const satisfies readonly PgTable[];

/**
 * 10. AI chat threads — messages and fileChatThreads cascade on thread
 * deletion. Subagent runs go by their member first: a run in a thread
 * shared with the account outlives that thread's owner. A run a legal hold
 * retains stays (`chatSubagentRunHeld`), as it does through its retention.
 * An email the account sent, or may have, stays with a chat a hold retains.
 */
export const deleteChatThreadsAndFileLinks = async ({
  tx,
  currentUserId,
  swept,
  actor,
}: AccountStepOptions): Promise<number> => {
  const links = await holdGovernedRows(
    tx
      .delete(fileChatThreads)
      .where(
        and(
          eq(fileChatThreads.userId, currentUserId),
          inOrganization(fileChatThreads.organizationId, swept),
          not(fileChatThreadHeld),
        ),
      )
      .returning({
        organizationId: fileChatThreads.organizationId,
        chatThreadId: fileChatThreads.chatThreadId,
      }),
    { tx, swept, chatOf: (link) => link.chatThreadId, matterOf: null },
  );
  const deletedActions = await holdGovernedRows(
    tx
      .delete(outboundActions)
      .where(
        and(
          eq(outboundActions.userId, currentUserId),
          inOrganization(outboundActions.organizationId, swept),
          not(outboundActionHeld),
        ),
      )
      .returning({
        organizationId: outboundActions.organizationId,
        chatThreadId: outboundActions.chatThreadId,
      }),
    { tx, swept, chatOf: (action) => action.chatThreadId, matterOf: null },
  );
  const userId = brandPersistedUserId(currentUserId);
  await recordAuditGroups({
    tx,
    groups: [
      ...Map.groupBy(deletedActions, (action) => action.organizationId),
    ].map(([organizationId, actions]) => ({
      bindings: {
        organizationId,
        workspaceId: null,
        userId,
        execution: {
          performer: { type: "user" as const, id: userId },
          trigger: { type: "system" as const, source: "account_deletion" },
        },
        ...actor,
      },
      events: [
        {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: organizationId,
          metadata: {
            change: "account-outbound-actions-deleted",
            actionCount: actions.length,
          },
        },
      ],
    })),
  });
  const runs = await holdGovernedRows(
    tx
      .delete(chatSubagentRuns)
      .where(
        and(
          eq(chatSubagentRuns.userId, currentUserId),
          inOrganization(chatSubagentRuns.organizationId, swept),
          not(chatSubagentRunHeld),
        ),
      )
      .returning({
        organizationId: chatSubagentRuns.organizationId,
        threadId: chatSubagentRuns.threadId,
      }),
    { tx, swept, chatOf: (run) => run.threadId, matterOf: null },
  );
  // Also keeps a thread whose own content is not held: a held subagent run in
  // it, of any member, would go with it through the cascade.
  const threads = await holdGovernedRows(
    tx
      .delete(chatThreads)
      .where(
        and(
          eq(chatThreads.userId, currentUserId),
          inOrganization(chatThreads.organizationId, swept),
          not(chatThreadHeld),
        ),
      )
      .returning({
        id: chatThreads.id,
        organizationId: chatThreads.organizationId,
      }),
    { tx, swept, chatOf: (thread) => thread.id, matterOf: null },
  );
  return links.length + deletedActions.length + runs.length + threads.length;
};

type LeaveOthersChatsOptions = {
  tx: Transaction;
  currentUserId: SafeId<"user">;
  organizationIds: readonly SafeId<"organization">[];
  /** Rung once the deletion's transaction has ended. */
  pings: ChatRunPings;
};

/**
 * What removing a member ends in chats other people own: the person's queued
 * messages and unsettled turn, then the shares that name them and their read
 * markers and pins. The chats and the messages in them stay.
 */
export const leaveOthersChats = async ({
  tx,
  currentUserId,
  organizationIds,
  pings,
}: LeaveOthersChatsOptions): Promise<void> => {
  for (const organizationId of organizationIds.toSorted()) {
    // db-await-in-loop: one organization's chats at a time, as a removal ends them.
    await endMemberCoworkOnTx({
      tx,
      pings,
      organizationId,
      recordAuditEvent: createBackgroundAuditRecorder({
        organizationId,
        workspaceId: null,
        ...accountDeletionAudit(currentUserId),
      }),
      userId: currentUserId,
    });
  }
  const readerStates = await tx
    .delete(chatThreadReaderStates)
    .where(eq(chatThreadReaderStates.userId, currentUserId))
    .returning({ id: chatThreadReaderStates.organizationId });
  const shares = await tx
    .delete(chatThreadShares)
    .where(eq(chatThreadShares.userId, currentUserId))
    .returning({ id: chatThreadShares.organizationId });
  const changed = new Set([...readerStates, ...shares].map(({ id }) => id));
  await recordAuditGroups({
    tx,
    groups: [...changed].map((changedIn) => ({
      bindings: {
        organizationId: changedIn,
        workspaceId: null,
        ...accountDeletionAudit(currentUserId),
      },
      events: [
        {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: changedIn,
          metadata: { change: "account-shared-chats-cleared" },
        },
      ],
    })),
  });
};

const DELETE_PRIVATE_READER_ANSWERS_TABLES = [
  legalReaderAnswers,
] as const satisfies readonly PgTable[];

/**
 * Private reader questions and generated answers belong to the deleting
 * account. Shared threads remain organization data; child messages cascade
 * with each deleted private parent.
 */
export const deletePrivateLegalReaderAnswers = async (
  tx: Transaction,
  currentUserId: SafeId<"user">,
): Promise<void> => {
  await tx.execute(
    sql`SELECT set_config(${ACCOUNT_ERASURE_USER_SETTING}, ${currentUserId}, true)`,
  );
  // audit: skip - the enclosing account deletion records the erasure
  await tx
    .delete(legalReaderAnswers)
    .where(
      and(
        eq(legalReaderAnswers.userId, currentUserId),
        eq(legalReaderAnswers.visibility, "private"),
      ),
    );
  await tx.execute(
    sql`SELECT set_config(${ACCOUNT_ERASURE_USER_SETTING}, '', true)`,
  );
};

const DELETE_PERSONAL_AI_MEMORIES_TABLES = [
  aiMemories,
] as const satisfies readonly PgTable[];

/**
 * 11. Assistant memory. The user row is soft-deleted, so the FK cascade on
 * `user_id` and the set-null on `created_by` never fire: remove personal
 * memories and the suggestions only this user could review, and clear their
 * attribution on memories others already rely on. A memory a legal hold
 * retains stays as it is (`aiMemoryHeld`).
 */
export const deletePersonalAiMemories = async ({
  tx,
  currentUserId,
  swept,
}: AccountStepOptions): Promise<{
  deleted: number;
  authorsCleared: number;
}> => {
  const userId = brandPersistedUserId(currentUserId);
  const inScope = inOrganization(aiMemories.organizationId, swept);

  const memories = await holdGovernedRows(
    tx
      .delete(aiMemories)
      .where(
        and(
          or(
            eq(aiMemories.userId, userId),
            and(
              eq(aiMemories.createdBy, userId),
              eq(aiMemories.status, "suggested"),
            ),
          ),
          inScope,
          not(aiMemoryHeld),
        ),
      )
      .returning({
        organizationId: aiMemories.organizationId,
        workspaceId: aiMemories.workspaceId,
      }),
    { tx, swept, chatOf: null, matterOf: (row) => row.workspaceId },
  );
  const cleared = await tx
    .update(aiMemories)
    .set({ createdBy: null })
    .where(and(eq(aiMemories.createdBy, userId), inScope, not(aiMemoryHeld)))
    .returning({ workspaceId: aiMemories.workspaceId });
  requireSweptMatters(
    swept,
    cleared.map((memory) => memory.workspaceId),
  );
  return { deleted: memories.length, authorsCleared: cleared.length };
};

const DELETE_WORKSPACE_VIEW_TEMPLATES_TABLES = [
  workspaceViewTemplates,
  agentSkills,
] as const satisfies readonly PgTable[];

/**
 * 12. Personal workspace view templates and agent skills.
 */
export const deletePersonalWorkspaceViewTemplatesAndAgentSkills = async (
  tx: Transaction,
  currentUserId: string,
): Promise<void> => {
  await tx
    .delete(workspaceViewTemplates)
    .where(eq(workspaceViewTemplates.userId, currentUserId));
  // Team skills belong to the organization. Their author row is anonymized.
  await tx
    .delete(agentSkills)
    .where(
      and(
        eq(agentSkills.userId, currentUserId),
        eq(agentSkills.scope, "private"),
      ),
    );
};

const DELETE_BILLING_RATES_TABLES = [
  rateEntries,
] as const satisfies readonly PgTable[];

/**
 * 13. Personal billing rates.
 */
export const deletePersonalBillingRates = async (
  tx: Transaction,
  currentUserId: string,
): Promise<void> => {
  await tx.delete(rateEntries).where(eq(rateEntries.userId, currentUserId));
};

const DELETE_SEARCH_HISTORY_TABLES = [
  searchHistoryEntries,
  searchHistoryCountryClears,
  searchHistoryOwners,
  searchHistoryTombstones,
] as const satisfies readonly PgTable[];

/**
 * 14. Personal search history, in every organization. The user row is
 * soft-deleted, so the `user_id` cascade never fires.
 */
export const deleteSearchHistory = async (
  tx: Transaction,
  currentUserId: SafeId<"user">,
): Promise<void> => {
  await tx
    .delete(searchHistoryTombstones)
    .where(eq(searchHistoryTombstones.userId, currentUserId));
  await tx
    .delete(searchHistoryOwners)
    .where(eq(searchHistoryOwners.userId, currentUserId));
  const deleted = tx.$with("deleted_account_search_history").as(
    tx
      .delete(searchHistoryEntries)
      .where(eq(searchHistoryEntries.userId, currentUserId))
      .returning({
        organizationId: searchHistoryEntries.organizationId,
        kind: searchHistoryEntries.kind,
      }),
  );
  const groups = await tx
    .with(deleted)
    .select({
      organizationId: deleted.organizationId,
      kind: deleted.kind,
      entryCount: count(),
    })
    .from(deleted)
    .groupBy(deleted.organizationId, deleted.kind);
  const byOrganization = new Map<SafeId<"organization">, typeof groups>();
  for (const group of groups) {
    const owned = byOrganization.get(group.organizationId);
    if (owned) {
      owned.push(group);
      continue;
    }
    byOrganization.set(group.organizationId, [group]);
  }
  const auditGroups = [...byOrganization].map(([organizationId, owned]) => {
    let entryCount = 0;
    for (const group of owned) {
      entryCount += group.entryCount;
    }
    return {
      bindings: {
        organizationId,
        workspaceId: null,
        userId: currentUserId,
        execution: {
          performer: { type: "user" as const, id: currentUserId },
          trigger: { type: "system" as const, source: "account_deletion" },
        },
      },
      events: [
        searchHistoryAuditEvent({
          resourceId: currentUserId,
          operation: "account-deletion",
          entryCount,
          kinds: owned.map(({ kind }) => kind),
        }),
      ],
    };
  });
  await recordAuditGroups({ tx, groups: auditGroups });
};

const DELETE_PUSH_DEVICES_TABLES = [
  pushDevices,
  timerActivityDevices,
] as const satisfies readonly PgTable[];

/**
 * 15. Mobile push devices and the phones that show the person's timer, in
 * every organization. A device token is personal
 * data with no history value, and the user row is soft-deleted, so the
 * `user_id` cascade never fires.
 */
export const deletePushDevices = async (
  tx: Transaction,
  currentUserId: SafeId<"user">,
): Promise<void> => {
  // audit: skip - the account deletion request records erasure of both device registrations.
  await tx.delete(pushDevices).where(eq(pushDevices.userId, currentUserId));
  await tx
    .delete(timerActivityDevices)
    .where(eq(timerActivityDevices.userId, currentUserId));
};

const DELETE_DESKTOP_RUNNERS_TABLES = [
  desktopRunners,
  desktopRunnerRuns,
] as const satisfies readonly PgTable[];

/**
 * 16. The person's desktop runners and their runs, in every organization,
 * recorded per organization. Runners go first, as a session claim locks a
 * runner before its runs; their runs cascade, and are then deleted by name
 * too, since each keeps its output key. Queued commands, events and folder
 * restores cascade. The user row is soft-deleted, so the `user_id` cascade
 * never fires.
 */
export const deleteDesktopRunners = async (
  tx: Transaction,
  currentUserId: SafeId<"user">,
): Promise<void> => {
  const removed = await tx
    .delete(desktopRunners)
    .where(eq(desktopRunners.userId, currentUserId))
    .returning({ organizationId: desktopRunners.organizationId });
  await tx
    .delete(desktopRunnerRuns)
    .where(eq(desktopRunnerRuns.userId, currentUserId));
  const runnersByOrganization = new Map<SafeId<"organization">, number>();
  for (const { organizationId } of removed) {
    runnersByOrganization.set(
      organizationId,
      (runnersByOrganization.get(organizationId) ?? 0) + 1,
    );
  }
  await recordAuditGroups({
    tx,
    groups: [...runnersByOrganization].map(([organizationId, runnerCount]) => ({
      bindings: {
        organizationId,
        workspaceId: null,
        userId: currentUserId,
        execution: {
          performer: { type: "user" as const, id: currentUserId },
          trigger: { type: "system" as const, source: "account_deletion" },
        },
      },
      events: [
        {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: organizationId,
          metadata: {
            change: "member-desktop-runners-cleared",
            userId: currentUserId,
            runnerCount,
          },
        },
      ],
    })),
  });
};

const DELETE_SKILL_BLIND_TESTS_TABLES = [
  skillBlindTests,
] as const satisfies readonly PgTable[];

/** The person's blind tests of skills. One a legal hold retains stays. */
export const deleteSkillBlindTests = async ({
  tx,
  currentUserId,
  swept,
}: AccountStepOptions): Promise<number> => {
  // audit: skip - the account deletion request records this erasure
  const tests = await holdGovernedRows(
    tx
      .delete(skillBlindTests)
      .where(
        and(
          eq(skillBlindTests.userId, currentUserId),
          inOrganization(skillBlindTests.organizationId, swept),
          not(skillBlindTestHeld),
        ),
      )
      .returning({
        organizationId: skillBlindTests.organizationId,
        workspaceId: skillBlindTests.workspaceId,
      }),
    { tx, swept, chatOf: null, matterOf: (row) => row.workspaceId },
  );
  return tests.length;
};

type HoldGovernedDeletion = {
  /** The rows the steps deleted, without those a foreign key took along. */
  deletedRecords: number;
  /** Shared memories that stay and no longer name the person. */
  clearedMemoryAuthors: number;
};

/**
 * Every deletion a legal hold can keep rows from. The account's deletion runs
 * it once for all its organizations, and the sweep that finishes what a hold
 * kept runs it again for one (`account-deletion-finish.ts`): a step a hold
 * governs belongs here, and nowhere else. `releaseFolioCollabSeedClaims` is the
 * one apart, since it locks matters before the account's tasks are handed over.
 */
export const deleteHoldGovernedContent = async (
  options: AccountObjectStepOptions,
): Promise<HoldGovernedDeletion> => {
  const desktopEdits = await deleteDesktopEditSessionsAndHandoffs(options);
  const signings = await deletePdfSigningSessions(options);
  const uploads = await deletePendingUploads(options);
  const files = await deleteUserFiles(options);
  const chats = await deleteChatThreadsAndFileLinks(options);
  const memories = await deletePersonalAiMemories(options);
  const blindTests = await deleteSkillBlindTests(options);
  return {
    deletedRecords:
      desktopEdits +
      signings +
      uploads +
      files +
      chats +
      memories.deleted +
      blindTests,
    clearedMemoryAuthors: memories.authorsCleared,
  };
};

const DELETE_PERSONAL_RECORDS_TABLES = [
  legalReaderAnnotations,
  savedTimeNarratives,
  billingDraftUserSettings,
  agentSkillLawMemberSettings,
  chatRunOnUserChoices,
  citationStyleUserChoices,
  inboxItemMarks,
  savedSearches,
  skillBuilds,
  templateLookupFormatUserDefaults,
  userProfessionalUseAcceptances,
  feedbackReports,
  clipboardPinEnvelopes,
  dictationLearnedFixes,
  chatBrowserSiteNotes,
  chatToolGrants,
  chatAgentPermissions,
  chatBrowserSiteGrants,
  chatLimitReminders,
] as const satisfies readonly PgTable[];

/**
 * 17. Personal records including encrypted clipboard pins, private reader notes,
 * saved narratives and searches, skill builds, billing-draft, citation and template preferences, the
 * dictation fixes learned from the member's corrections, the research notes
 * the agent kept about websites, the standing tool and website approvals, the
 * usage-limit reminders, and the professional-use acceptance. Shared reader notes stay with the
 * organization. Filed feedback stays with the maintainers without its
 * reporter link. The user row is soft-deleted, so none of these foreign-key
 * actions fire on their own.
 */
export const deletePersonalRecords = async (
  tx: Transaction,
  currentUserId: SafeId<"user">,
): Promise<void> => {
  // These tables admit the owner connection only for the erasing account.
  await tx.execute(
    sql`SELECT set_config(${ACCOUNT_ERASURE_USER_SETTING}, ${currentUserId}, true)`,
  );
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(legalReaderAnnotations)
    .where(
      and(
        eq(legalReaderAnnotations.userId, currentUserId),
        eq(legalReaderAnnotations.visibility, "private"),
      ),
    );
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(savedTimeNarratives)
    .where(eq(savedTimeNarratives.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(billingDraftUserSettings)
    .where(eq(billingDraftUserSettings.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(chatRunOnUserChoices)
    .where(eq(chatRunOnUserChoices.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(agentSkillLawMemberSettings)
    .where(eq(agentSkillLawMemberSettings.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(citationStyleUserChoices)
    .where(eq(citationStyleUserChoices.userId, currentUserId));
  await tx
    .delete(inboxItemMarks)
    .where(eq(inboxItemMarks.userId, currentUserId));
  // A colleague's item stays with them; only whom they gave it to goes.
  await tx
    .update(inboxItemMarks)
    .set({ passedOnTo: null })
    .where(eq(inboxItemMarks.passedOnTo, currentUserId));
  await tx.execute(
    sql`SELECT set_config(${ACCOUNT_ERASURE_USER_SETTING}, '', true)`,
  );
  // audit: skip - the account deletion request records this erasure
  await tx.delete(savedSearches).where(eq(savedSearches.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx.delete(skillBuilds).where(eq(skillBuilds.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(templateLookupFormatUserDefaults)
    .where(eq(templateLookupFormatUserDefaults.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(userProfessionalUseAcceptances)
    .where(eq(userProfessionalUseAcceptances.userId, currentUserId));
  await clearPersonalDesktopData(tx, currentUserId, { type: "account" });
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(chatBrowserSiteNotes)
    .where(eq(chatBrowserSiteNotes.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(chatToolGrants)
    .where(eq(chatToolGrants.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(chatAgentPermissions)
    .where(eq(chatAgentPermissions.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(chatBrowserSiteGrants)
    .where(eq(chatBrowserSiteGrants.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .delete(chatLimitReminders)
    .where(eq(chatLimitReminders.userId, currentUserId));
  // audit: skip - the account deletion request records this erasure
  await tx
    .update(feedbackReports)
    .set({ userId: null })
    .where(eq(feedbackReports.userId, currentUserId));
};

const DELETE_LIBRARY_USAGE_TABLES = [
  libraryUsageEvents,
] as const satisfies readonly PgTable[];

/**
 * 18. The person's library uses, in every organization. The items they used
 * are marked for a recount, which takes the uses out of the ninety-day
 * totals and the person out of the people counts. The all-time counts name
 * no one and keep the uses: those no recount has counted yet are added here,
 * before they are erased. The user row is soft-deleted, so the `user_id`
 * cascade never fires.
 */
export const deleteLibraryUsage = async (
  tx: Transaction,
  currentUserId: SafeId<"user">,
): Promise<void> => {
  await lockLibraryUsageItemsUsedBy(tx, currentUserId);
  // One statement: the uses it adds to the all-time counts are exactly those
  // it erases.
  const erased = await tx.execute<{
    organization_id: SafeId<"organization">;
    use_count: number;
  }>(sql`
    WITH erased AS (
      DELETE FROM ${libraryUsageEvents}
      WHERE user_id = ${currentUserId}
      RETURNING organization_id, item_kind, item_id, occurred_at, all_time_counted
    ),
    per_item AS (
      SELECT organization_id, item_kind, item_id,
        (count(*) FILTER (WHERE NOT all_time_counted))::integer AS uncounted,
        max(occurred_at) FILTER (WHERE NOT all_time_counted) AS last_uncounted_at
      FROM erased
      GROUP BY organization_id, item_kind, item_id
    ),
    marked AS (
      UPDATE ${libraryUsageItems} AS item
      SET refresh_due_at = LEAST(COALESCE(item.refresh_due_at, now()), now()),
        all_time_uses = item.all_time_uses + per_item.uncounted,
        last_used_at = GREATEST(item.last_used_at, per_item.last_uncounted_at)
      FROM per_item
      WHERE item.organization_id = per_item.organization_id
        AND item.item_kind = per_item.item_kind
        AND item.item_id = per_item.item_id
      RETURNING 1
    )
    SELECT organization_id, count(*)::integer AS use_count
    FROM erased
    GROUP BY organization_id`);
  const groups = erased.map((group) => ({
    bindings: {
      organizationId: group.organization_id,
      workspaceId: null,
      userId: currentUserId,
      execution: {
        performer: { type: "user" as const, id: currentUserId },
        trigger: { type: "system" as const, source: "account_deletion" },
      },
    },
    events: [
      libraryUsageAuditEvent({
        resourceId: currentUserId,
        useCount: group.use_count,
      }),
    ],
  }));
  await recordAuditGroups({ tx, groups });
};

export type RecordAccountDeletionRequestParams = {
  tx: Transaction;
  deletionRequestId: SafeId<"accountDeletionRequest">;
  currentUserId: string;
  organizationIds: SafeId<"organization">[];
  workspaceIds: SafeId<"workspace">[];
  taskReassignmentCount: number;
  s3KeysToDelete: string[];
  storageCleanupNotBefore?: Date | null;
  retainedWorkspaceIds: readonly SafeId<"workspace">[];
};

/**
 * Records the account-deletion request — used both as an audit trail and,
 * when there are S3 keys to reclaim, as the work item the storage-cleanup
 * queue processes after the transaction commits.
 */
export const recordAccountDeletionRequest = async ({
  tx,
  deletionRequestId,
  currentUserId,
  organizationIds,
  workspaceIds,
  taskReassignmentCount,
  s3KeysToDelete,
  storageCleanupNotBefore,
  retainedWorkspaceIds,
}: RecordAccountDeletionRequestParams): Promise<void> => {
  const effectChunks = createS3DeletionEffectChunks(s3KeysToDelete);
  await tx.insert(accountDeletionRequests).values({
    id: deletionRequestId,
    userId: currentUserId,
    organizationIds,
    workspaceIds,
    taskReassignmentCount,
    erasureReport: {
      retainedMatterContent: retainedWorkspaceIds.map((id) => ({
        workspaceId: id,
        reason: "establishment_or_defence_of_legal_claims",
      })),
    },
    status: s3KeysToDelete.length > 0 ? "pending" : "completed",
    storageCleanup: {
      s3Keys: s3KeysToDelete,
      ...(storageCleanupNotBefore === undefined ||
      storageCleanupNotBefore === null
        ? {}
        : { notBefore: storageCleanupNotBefore.toISOString() }),
    },
    completedAt: s3KeysToDelete.length > 0 ? null : new Date(),
  });

  if (effectChunks.length > 0) {
    await consumeInBatches({
      batchSize: DESTRUCTIVE_EFFECT_CHUNK_INSERT_BATCH_SIZE,
      consume: async (batch) => {
        // audit: skip — durable chunks execute the storage portion of the
        // parent account-deletion audit record; they carry no independent
        // user action.
        await tx.insert(accountDeletionEffectChunks).values(
          batch.map((chunk) => ({
            chunkIndex: chunk.chunkIndex,
            effectType: chunk.effectType,
            id: createSafeId<"accountDeletionEffectChunk">(),
            payloadHash: chunk.payloadHash,
            requestId: deletionRequestId,
            s3Keys: chunk.s3Keys,
          })),
        );
      },
      items: effectChunks,
    });
  }
};

/**
 * Hands what a hold kept to `legalHolds.finishAccountDeletions`, one row per
 * organization that still has content of the account.
 */
export const recordAccountDeletionRemainders = async (
  tx: Transaction,
  currentUserId: SafeId<"user">,
): Promise<void> => {
  const organizationIds = await organizationsWithAccountContent(
    tx,
    currentUserId,
  );
  if (organizationIds.length === 0) {
    return;
  }
  // audit: skip - verifyAndDeleteUser records the parent account-deletion request in this transaction.
  await tx.insert(accountDeletionRemainders).values(
    organizationIds.map((id) => ({
      userId: currentUserId,
      organizationId: id,
    })),
  );
};

/**
 * Every table explicitly deleted, cleared, or reassigned by a step in
 * `verifyAndDeleteUser`. Derived from the `*_TABLES` constants declared
 * next to each step above, rather than maintained as a free-floating list,
 * so it cannot silently drift from the actual deletion code.
 *
 * See `account-deletion-coverage.test.ts` for how this is checked against
 * the schema.
 */
export const ACCOUNT_DELETION_MANUAL_TABLES = [
  ...REVOKE_AUTH_CREDENTIALS_TABLES,
  ...REVOKE_OAUTH_TOKENS_TABLES,
  ...DELETE_CONNECTED_CREDENTIALS_TABLES,
  ...END_ORGANIZATION_PRESENCE_TABLES,
  ...CLEAR_WORKSPACE_LEAD_ROLE_TABLES,
  ...REASSIGN_ACTIVE_TASKS_TABLES,
  ...RESET_FOLIO_COLLAB_USER_STATE_TABLES,
  ...RELEASE_FOLIO_COLLAB_SEED_CLAIMS_TABLES,
  ...DELETE_DESKTOP_EDIT_SESSIONS_TABLES,
  ...DELETE_PDF_SIGNING_SESSIONS_TABLES,
  ...DELETE_PENDING_UPLOADS_TABLES,
  ...DELETE_FILE_COMPARISON_UPLOADS_TABLES,
  ...DELETE_ACCOUNT_EXPORTS_TABLES,
  ...DELETE_USER_FILES_TABLES,
  ...DELETE_CHAT_THREADS_TABLES,
  ...DELETE_PRIVATE_READER_ANSWERS_TABLES,
  ...DELETE_PERSONAL_AI_MEMORIES_TABLES,
  ...DELETE_WORKSPACE_VIEW_TEMPLATES_TABLES,
  ...DELETE_BILLING_RATES_TABLES,
  ...DELETE_SEARCH_HISTORY_TABLES,
  ...DELETE_PUSH_DEVICES_TABLES,
  ...DELETE_DESKTOP_RUNNERS_TABLES,
  ...DELETE_SKILL_BLIND_TESTS_TABLES,
  ...DELETE_PERSONAL_RECORDS_TABLES,
  ...DELETE_LIBRARY_USAGE_TABLES,
] as const satisfies readonly PgTable[];

type AccountDeletionNonFkOwnership = {
  [
    Table in (typeof ACCOUNT_DELETION_MANUAL_TABLES)[number] as Table["_"]["name"]
  ]: {
    table: Table;
    userColumn: AnyPgColumn<{
      tableName: Table["_"]["name"];
      dataType: "string";
      data: string;
    }>;
  };
}[(typeof ACCOUNT_DELETION_MANUAL_TABLES)[number]["_"]["name"]];

// These ownership columns are application bindings without a database FK.
export const ACCOUNT_DELETION_NON_FK_OWNERSHIP = [
  { table: agentRegistration, userColumn: agentRegistration.boundUserId },
  { table: agentDelegation, userColumn: agentDelegation.userId },
  // A run's owner is bound through its runner, whose `user_id` holds the FK.
  { table: desktopRunnerRuns, userColumn: desktopRunnerRuns.userId },
] as const satisfies readonly AccountDeletionNonFkOwnership[];
