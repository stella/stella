import { panic, Result } from "better-result";
import { and, eq, inArray, isNotNull, isNull, not, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import { MEMBER_REMOVAL_BUSY_CODE } from "@stll/api-contract";
import { compareCodeUnit } from "@stll/collation";

import { agentDelegation, agentRegistration } from "@/api/db/agent-auth-schema";
import {
  apikey,
  invitation,
  member,
  oauthAccessToken,
  oauthConsent,
  oauthRefreshToken,
  organization,
  session,
} from "@/api/db/auth-schema";
import { lifecycleIn, lifecycleIs } from "@/api/db/literal-comparison";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { abortTransaction } from "@/api/db/safe-db";
import {
  agentSkillGrants,
  agentSkillLawMemberSettings,
  billingDraftUserSettings,
  chatAgentPermissions,
  chatBrowserSiteGrants,
  chatBrowserSiteNotes,
  chatLimitReminders,
  chatQueuedMessages,
  chatThreadReaderStates,
  chatThreads,
  chatThreadShares,
  chatToolGrants,
  chatTurns,
  clipboardPinEnvelopes,
  contacts,
  correspondence,
  desktopEditHandoffs,
  desktopEditSessions,
  desktopPresence,
  desktopRunnerFolderRestores,
  desktopRunnerRuns,
  desktopRunners,
  dictationLearnedFixes,
  entities,
  flowDefinitions,
  flowRuns,
  flowRunSteps,
  folioCollabRooms,
  folioCollabRoomTokens,
  mcpOAuthState,
  mcpUserConnections,
  mcpWebHandoff,
  organizationGroupMembers,
  outboundActions,
  pdfSigningSessions,
  requestIdempotencyReceipts,
  searchHistoryCountryClears,
  searchHistoryEntries,
  searchHistoryOwners,
  searchHistoryTombstones,
  sharepointConnections,
  sharepointOAuthState,
  taskAssignees,
  timeEntries,
  timerActivityDevices,
  timeTimers,
  WORK_OBLIGATION_EVENT_TYPE,
  WORK_OBLIGATION_STATUS,
  workObligationEvents,
  workObligations,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { runScopedWorkInTransaction } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import {
  coworkEndedAuditEvent,
  endInFlightCoworkOnTx,
} from "@/api/handlers/chat/thread-shares/shared";
import { ACTIVE_TASK_REASSIGNMENT_STATUSES } from "@/api/lib/account-deletion-reassignment";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import type { AuditExecutionContext, AuditRecorder } from "@/api/lib/audit-log";
import { removeOrganizationMemberWithAuthArtifacts } from "@/api/lib/auth-artifacts";
import { TIME_ENTRY_REVIEW_TRANSITIONS } from "@/api/lib/billing/time-entry-approval";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import type { ChatRunPings } from "@/api/lib/chat/chat-run-pings";
import {
  lockChatOwnerStoredContentTransitionOnTx,
  tryLockAccountChatOwnerStoredContentTransitionsOnTx,
} from "@/api/lib/chat/thread-stored-content-egress";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/lib/chat/turn-status";
import {
  desktopEditClosureColumns,
  holdOrganizationMembers,
  holdsChatThreadRows,
  lockChatThreadsNoWaitOnTx,
  lockDepartingTimePolicies,
  lockMemberDesktopEditPage,
  lockOpenSigningPage,
  lockRequestReceiptPrincipalRows,
  lockWorkspaceLifecycles,
  retainMatterRows,
  tryLockDepartingTimerOwner,
  withAggregateLock,
} from "@/api/lib/db/aggregate-lock";
import { withOwnerOrganizationScope } from "@/api/lib/db/owner-organization-scope";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import { clearOrganizationCorrespondenceAssignments } from "@/api/lib/email/correspondence/offboarding";
import { NEVER_SENT_OUTBOUND_ACTION_STATUSES } from "@/api/lib/email/outbound-action-delivery";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { MAX_FLOW_STEPS } from "@/api/lib/flows/flow-types";
import { LIMITS } from "@/api/lib/limits";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { scheduleDesktopEditCheckpointCleanup } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";
import { enqueueContactSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import {
  ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
  lockAssignablePeople,
} from "@/api/lib/tasks/assignment-membership";
import { TASK_ASSIGNEE_AUDIT_CHANGE } from "@/api/lib/tasks/task-change-audit";
import { closeRemovedMemberActiveTimer } from "@/api/lib/time-entry-offboarding";
import {
  accountContentChatIds,
  accountRoomClaim,
  folioCollabRoomHeld,
  outboundActionHeld,
  readAccountContentMatterIds,
  shareDepartingOrganizationFence,
} from "@/api/lib/workspaces/legal-holds/holds";
import type { AccountContentScope } from "@/api/lib/workspaces/legal-holds/holds";

type AssignmentScope =
  | { type: "workspace"; workspaceId: SafeId<"workspace"> }
  | { type: "organization"; organizationId: SafeId<"organization"> }
  | { type: "account" };

/**
 * Who ends a membership: a signed-in user, the member who leaves from one of
 * their own browser sessions, or the organization's directory through the
 * SCIM connection that authenticated the request.
 */
type MemberRemovalActor =
  | { type: "user"; userId: SafeId<"user"> }
  | { type: "leaving-member"; userId: SafeId<"user">; sessionId: string }
  | { type: "directory"; connectionId: string };

const MEMBER_REMOVAL_TRIGGER = {
  type: "system",
  source: "membership_removal",
} as const satisfies AuditExecutionContext["trigger"];

type MemberRemovalAudit = {
  userId: string;
  execution: AuditExecutionContext;
};

/** The audit identity of a removal's rows. */
const memberRemovalAudit = (actor: MemberRemovalActor): MemberRemovalAudit => {
  switch (actor.type) {
    case "user":
    case "leaving-member":
      return {
        userId: actor.userId,
        execution: {
          performer: { type: "user", id: actor.userId },
          trigger: MEMBER_REMOVAL_TRIGGER,
        },
      };
    case "directory":
      return {
        userId: TENANT_SYSTEM_ACTOR.scimDirectory,
        execution: {
          performer: { type: "service", id: actor.connectionId, name: null },
          trigger: MEMBER_REMOVAL_TRIGGER,
        },
      };
    default: {
      actor satisfies never;
      return panic("Unhandled member removal actor");
    }
  }
};

/** How the audit log names the end of a membership. */
const membershipEndChange = (actor: MemberRemovalActor) => {
  switch (actor.type) {
    case "leaving-member":
      return "member-left";
    case "user":
    case "directory":
      return "member-removed";
    default: {
      actor satisfies never;
      return panic("Unhandled member removal actor");
    }
  }
};

/** The person a removal's history rows name; a directory is none. */
const memberRemovalActorUserId = (
  actor: MemberRemovalActor,
): SafeId<"user"> | null => {
  switch (actor.type) {
    case "user":
    case "leaving-member":
      return actor.userId;
    case "directory":
      return null;
    default: {
      actor satisfies never;
      return panic("Unhandled member removal actor");
    }
  }
};

type ClearMemberAssignmentsOptions = {
  tx: Transaction;
  scope: AssignmentScope;
  userId: SafeId<"user">;
  actor: MemberRemovalActor;
  reassignTo?: SafeId<"user"> | undefined;
  recordAuditEvent?: AuditRecorder | undefined;
};

/** A departure met work in progress: the caller retries it as it was. */
export const memberCleanupBusy = () =>
  new HandlerError({
    status: 409,
    code: MEMBER_REMOVAL_BUSY_CODE,
    retryable: true,
    message: "Other work is in progress. Please try again shortly.",
  });

/** Existing account deletion holds organization membership first; never wait on its inverse. */
export const tryLockMemberCleanupWorkspace = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace">,
) => {
  const advisory = await tx
    .select({
      locked: sql<boolean>`pg_try_advisory_xact_lock(hashtext(${workspaceId}))`,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!advisory.at(0)?.locked) {
    abortTransaction(memberCleanupBusy());
  }
  const locked = await Result.tryPromise({
    try: async () =>
      await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for("update", { noWait: true }),
    catch: (error) => error,
  });
  if (Result.isError(locked)) {
    abortTransaction(
      isPgError(locked.error, PG_ERROR.LOCK_NOT_AVAILABLE)
        ? memberCleanupBusy()
        : locked.error,
    );
  }
  if (locked.value.length > 0) {
    retainMatterRows(tx, [workspaceId]);
  }
};

type TryHoldTaskRecipientsOptions = {
  tx: Transaction;
  organizationIds: readonly SafeId<"organization">[];
  userIds: readonly string[];
};

/**
 * Holds the memberships of the people who take over tasks during account
 * erasure, so none of them leaves the organization unseen. Erasure already
 * holds a membership and its matters, so it never waits here: two people
 * handing work to each other would wait for one another.
 */
export const tryHoldTaskRecipients = async (
  options: TryHoldTaskRecipientsOptions,
) => {
  const held = await Result.tryPromise({
    try: async () =>
      await holdOrganizationMembers({ ...options, noWait: true }),
    catch: (error) => error,
  });
  if (Result.isError(held)) {
    abortTransaction(
      isPgError(held.error, PG_ERROR.LOCK_NOT_AVAILABLE)
        ? memberCleanupBusy()
        : held.error,
    );
  }
};

const openTaskStatus = or(
  isNull(entities.status),
  inArray(entities.status, ACTIVE_TASK_REASSIGNMENT_STATUSES),
);

const memberWorkspaceScope = (scope: AssignmentScope) => {
  if (scope.type === "workspace") {
    return eq(workspaces.id, scope.workspaceId);
  }
  if (scope.type === "organization") {
    return eq(workspaces.organizationId, scope.organizationId);
  }
  return undefined;
};

const clearMemberObligationOwners = async ({
  tx,
  scope,
  userId,
  actor,
  reassignTo,
}: ClearMemberAssignmentsOptions) => {
  if (scope.type === "organization") {
    const ownershipScope = and(
      eq(workspaces.organizationId, scope.organizationId),
      eq(workObligations.ownerUserId, userId),
      inArray(workObligations.status, [
        WORK_OBLIGATION_STATUS.ACTIVE,
        WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
      ]),
    );
    const ownedRows = tx
      .select({ id: workObligations.entityId })
      .from(workObligations)
      .innerJoin(workspaces, eq(workspaces.id, workObligations.workspaceId))
      .where(ownershipScope);
    const rowCount = await tx.$count(ownedRows.as("owned_rows"));
    for (
      let remaining = rowCount;
      remaining > 0;
      remaining -= LIMITS.memberRemovalCleanupBatchSize
    ) {
      // db-await-in-loop: drain mutable ownership in bounded audited batches.
      const owned = await tx
        .select({
          entityId: workObligations.entityId,
          workspaceId: workObligations.workspaceId,
          status: workObligations.status,
        })
        .from(workObligations)
        .innerJoin(workspaces, eq(workspaces.id, workObligations.workspaceId))
        .where(ownershipScope)
        .orderBy(workObligations.workspaceId, workObligations.entityId)
        .limit(LIMITS.memberRemovalCleanupBatchSize)
        .for("update", { of: workObligations });
      if (owned.length === 0) {
        break;
      }
      const nextOwnerUserId = reassignTo ?? null;
      const nextStatus = reassignTo
        ? WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT
        : WORK_OBLIGATION_STATUS.UNASSIGNED;
      if (reassignTo) {
        for (const workspaceId of [
          ...new Set(owned.map((row) => row.workspaceId)),
        ].toSorted()) {
          // db-await-in-loop: validate held replacement memberships in matter order.
          const members = await lockAssignablePeople({
            tx,
            workspaceId,
            userIds: [reassignTo],
          });
          if (!members.has(reassignTo)) {
            abortTransaction(
              new HandlerError({
                status: 400,
                message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
              }),
            );
          }
        }
      }
      if (owned.length > 0) {
        // db-await-in-loop: transition this held ownership page before consuming the next counted batch.
        const changed = await transitionBatch({
          tx,
          spec: TRANSITIONS.workObligations,
          ids: owned.map(({ entityId }) => entityId),
          options: {
            from: [
              WORK_OBLIGATION_STATUS.ACTIVE,
              WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
            ],
            to: nextStatus,
            set: {
              ownerUserId: nextOwnerUserId,
              acknowledgedAt: null,
              acknowledgedByUserId: null,
              updatedAt: new Date(),
            },
          },
          recordTransitionAuditEvent: async (auditTx, rows) => {
            const changedIds = new Set(rows.map(({ id }) => id));
            const changedOwners = owned.filter(({ entityId }) =>
              changedIds.has(entityId),
            );
            await auditTx.insert(workObligationEvents).values(
              changedOwners.map((row) => ({
                id: createSafeId<"workObligationEvent">(),
                workspaceId: row.workspaceId,
                obligationEntityId: row.entityId,
                actorUserId: memberRemovalActorUserId(actor),
                type: WORK_OBLIGATION_EVENT_TYPE.DELEGATED,
                details: {
                  type: "ownership_changed" as const,
                  previousOwnerUserId: userId,
                  nextOwnerUserId,
                  cause: "owner_removed_from_workspace" as const,
                },
                occurredAt: new Date(),
              })),
            );
            const recorder = createBackgroundAuditRecorder({
              organizationId: scope.organizationId,
              workspaceId: null,
              ...memberRemovalAudit(actor),
            });
            await recorder(
              auditTx,
              changedOwners.map((row) => ({
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
                resourceId: row.entityId,
                workspaceId: row.workspaceId,
                changes: {
                  ownerUserId: { old: userId, new: nextOwnerUserId },
                  status: { old: row.status, new: nextStatus },
                },
                metadata: { cause: "membership_removed" },
              })),
            );
          },
        });
        if (changed.length !== owned.length) {
          panic("Locked obligation ownership changed during member removal");
        }
      }
    }
  }
};

const clearMemberTaskAssignments = async ({
  tx,
  scope,
  userId,
  actor,
  reassignTo,
  recordAuditEvent,
}: ClearMemberAssignmentsOptions) => {
  const workspaceScope = memberWorkspaceScope(scope);
  const assignmentScope = and(
    eq(taskAssignees.userId, userId),
    workspaceScope,
    // Completed and cancelled tasks keep their former assignee as
    // history; only open work moves or returns to the matter.
    openTaskStatus,
  );
  const assignedRows = tx
    .select({ id: taskAssignees.entityId })
    .from(taskAssignees)
    .innerJoin(workspaces, eq(workspaces.id, taskAssignees.workspaceId))
    .innerJoin(entities, eq(entities.id, taskAssignees.entityId))
    .where(assignmentScope);
  const rowCount = await tx.$count(assignedRows.as("assigned_rows"));
  for (
    let remaining = rowCount;
    remaining > 0;
    remaining -= LIMITS.memberRemovalCleanupBatchSize
  ) {
    // db-await-in-loop: drain assignment rows in bounded audited batches.
    const assigned = await tx
      .select({
        entityId: taskAssignees.entityId,
        role: taskAssignees.role,
        workspaceId: taskAssignees.workspaceId,
        organizationId: workspaces.organizationId,
      })
      .from(taskAssignees)
      .innerJoin(workspaces, eq(workspaces.id, taskAssignees.workspaceId))
      .innerJoin(entities, eq(entities.id, taskAssignees.entityId))
      .where(assignmentScope)
      .orderBy(taskAssignees.entityId)
      .limit(LIMITS.memberRemovalCleanupBatchSize);
    if (assigned.length === 0) {
      break;
    }
    const byWorkspace = Map.groupBy(assigned, (row) => row.workspaceId);
    // Validate every destination before any write; an invalid handoff is atomic.
    if (reassignTo) {
      for (const workspaceId of [...byWorkspace.keys()].toSorted()) {
        // db-await-in-loop: one held membership per affected matter, in deterministic order.
        const members = await lockAssignablePeople({
          tx,
          workspaceId,
          userIds: [reassignTo],
        });
        if (!members.has(reassignTo)) {
          abortTransaction(
            new HandlerError({
              status: 400,
              message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
            }),
          );
        }
      }
    }
    if (assigned.length > 0) {
      // db-await-in-loop: clear this page before the next read.
      await tx.delete(taskAssignees).where(
        and(
          eq(taskAssignees.userId, userId),
          inArray(
            taskAssignees.entityId,
            assigned.map(({ entityId }) => entityId),
          ),
        ),
      );
      if (reassignTo) {
        // db-await-in-loop: preserve this bounded replacement batch.
        await tx
          .insert(taskAssignees)
          .values(
            assigned.map((row) => ({
              entityId: row.entityId,
              role: row.role,
              workspaceId: row.workspaceId,
              userId: reassignTo,
            })),
          )
          .onConflictDoNothing({
            target: [taskAssignees.entityId, taskAssignees.userId],
          });
      }
    }
    const auditGroups = [...byWorkspace.values()].flatMap((rows) => {
      const first = rows.at(0);
      if (!first) {
        return [];
      }
      return [
        {
          bindings: {
            organizationId: first.organizationId,
            workspaceId: first.workspaceId,
            ...memberRemovalAudit(actor),
          },
          events: rows.map((row) => ({
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
            resourceId: row.entityId,
            workspaceId: row.workspaceId,
            changes: {
              assigneeUserId: { old: userId, new: reassignTo ?? null },
            },
            metadata: {
              kind: "task" as const,
              change: reassignTo
                ? "assignee-reassigned"
                : TASK_ASSIGNEE_AUDIT_CHANGE.REMOVED,
              role: row.role,
              cause: "membership_removed",
            },
          })),
        },
      ];
    });
    // db-await-in-loop: audit the changed page before consuming the next counted batch.
    await recordAuditGroups({ tx, groups: auditGroups, recordAuditEvent });
  }
};

type RecordMemberSessionTransitionsOptions = {
  status: "revoked" | "cancelled";
  tx: Transaction;
  actor: MemberRemovalActor;
  /** Whose sessions they were: the person who leaves. */
  userId: SafeId<"user">;
  resourceType:
    | typeof AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION
    | typeof AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION;
  rows: readonly {
    id: string;
    workspaceId: SafeId<"workspace">;
    organizationId: SafeId<"organization">;
  }[];
  recordAuditEvent?: AuditRecorder | undefined;
};

const recordMemberSessionTransitions = async ({
  status,
  tx,
  actor,
  userId,
  resourceType,
  rows,
  recordAuditEvent,
}: RecordMemberSessionTransitionsOptions) => {
  await recordAuditGroups({
    tx,
    recordAuditEvent,
    groups: rows.map((row) => ({
      bindings: {
        organizationId: row.organizationId,
        workspaceId: row.workspaceId,
        ...memberRemovalAudit(actor),
      },
      events: [
        {
          action: AUDIT_ACTION.UPDATE,
          resourceType,
          resourceId: row.id,
          workspaceId: row.workspaceId,
          changes: { status: { old: "open", new: status } },
          metadata: { cause: "membership_removed", userId },
        },
      ],
    })),
  });
};

type CloseMemberExchangesOptions = ClearMemberAssignmentsOptions & {
  /** The person nested work runs as; the exchanges closed are `userId`'s. */
  nestedUserId: SafeId<"user">;
};

const closeMemberExchanges = async ({
  tx,
  scope,
  userId,
  actor,
  recordAuditEvent,
  nestedUserId,
}: CloseMemberExchangesOptions) => {
  // audit: skip - removeWorkspaceMemberHandler and removeOrganizationMemberInTransaction record lifecycle audit rows; verifyAndDeleteUser calls recordAccountDeletionRequest in the same transaction.
  const workspaceScope = memberWorkspaceScope(scope);
  const scopedWorkspaces = tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(workspaceScope);
  const now = new Date();
  // A pending takeover would hand the departing member a fresh session token.
  await tx
    .update(desktopEditSessions)
    .set({ takeoverRequestedBy: null, takeoverRequestedAt: null })
    .where(
      and(
        inArray(desktopEditSessions.workspaceId, scopedWorkspaces),
        eq(desktopEditSessions.takeoverRequestedBy, userId),
        lifecycleIs(desktopEditSessions.status, "open"),
      ),
    );
  // A removal from the organization ends the handoffs with the member's other
  // credentials, later in this transaction.
  if (scope.type !== "organization") {
    await tx
      .update(desktopEditHandoffs)
      .set({ expiresAt: now, updatedAt: now })
      .where(
        and(
          inArray(desktopEditHandoffs.workspaceId, scopedWorkspaces),
          eq(desktopEditHandoffs.createdBy, userId),
          sql`${desktopEditHandoffs.expiresAt} > ${now}`,
        ),
      );
  }
  const signingScope = and(
    inArray(pdfSigningSessions.workspaceId, scopedWorkspaces),
    eq(pdfSigningSessions.createdBy, userId),
    eq(pdfSigningSessions.status, "open"),
  );
  const signingCount = await tx.$count(pdfSigningSessions, signingScope);
  for (
    let remaining = signingCount;
    remaining > 0;
    remaining -= LIMITS.memberRemovalCleanupBatchSize
  ) {
    // db-await-in-loop: discover a bounded signing page after the matter prefix.
    const signing = await tx
      .select({
        id: pdfSigningSessions.id,
        workspaceId: pdfSigningSessions.workspaceId,
        organizationId: workspaces.organizationId,
      })
      .from(pdfSigningSessions)
      .innerJoin(workspaces, eq(workspaces.id, pdfSigningSessions.workspaceId))
      .where(signingScope)
      .orderBy(
        sql`${workspaces.organizationId} COLLATE "C"`,
        pdfSigningSessions.id,
      )
      .limit(LIMITS.memberRemovalCleanupBatchSize);
    if (signing.length === 0) {
      break;
    }
    const byOrganization = Map.groupBy(
      signing,
      (signingSession) => signingSession.organizationId,
    );
    const organizations = [...byOrganization];
    const closeNextOrganization = async (index: number): Promise<number> => {
      const next = organizations.at(index);
      if (next === undefined) {
        return 0;
      }
      const [organizationId, organizationSessions] = next;
      const changed = await runScopedWorkInTransaction({
        tx,
        organizationId,
        userId: nestedUserId,
        workspaceScope: {
          type: WORKSPACE_ACCESS_MODE.explicit,
          workspaceIds: [
            ...new Set(organizationSessions.map((row) => row.workspaceId)),
          ],
        },
        fn: async (scopedTx) => {
          const held = await lockOpenSigningPage({
            tx: scopedTx,
            sessions: organizationSessions,
          });
          const transitioned = await transitionBatch({
            tx: scopedTx,
            spec: TRANSITIONS.pdfSigningSessions,
            ids: held.map(({ id }) => id),
            options: {
              from: ["open"],
              to: "cancelled",
              set: {
                closeReason: "expired",
                closedAt: now,
                handoffExpiresAt: now,
                tokenExpiresAt: now,
              },
            },
            recordTransitionAuditEvent: async (auditTx, rows) => {
              const ids = new Set(rows.map(({ id }) => id));
              await recordMemberSessionTransitions({
                status: "cancelled",
                tx: auditTx,
                actor,
                userId,
                resourceType: AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION,
                rows: organizationSessions.filter(({ id }) => ids.has(id)),
                recordAuditEvent,
              });
            },
          });
          if (transitioned.length !== held.length) {
            panic("Locked signing sessions changed during member removal");
          }
          return transitioned.length;
        },
      });
      return changed + (await closeNextOrganization(index + 1));
    };
    // db-await-in-loop: bounded signing pages must lock, transition and audit in organization/session order before the next page.
    await closeNextOrganization(0);
  }
};

/**
 * Signings are read only under the name of their matter. A removal from one
 * matter names it, since a chat's transaction names none, and stays the
 * remover's. The other removals run on the owner connection, which reads
 * every matter.
 */
const closeMemberExchangesInMatters = async (
  options: ClearMemberAssignmentsOptions,
) => {
  const { tx, scope, userId, actor } = options;
  if (scope.type !== "workspace") {
    await closeMemberExchanges({ ...options, nestedUserId: userId });
    return;
  }
  const { workspaceId } = scope;
  const matters = await tx
    .select({ organizationId: workspaces.organizationId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  const { organizationId } =
    matters.at(0) ?? panic("The matter of a removal is out of reach");
  const nestedUserId =
    memberRemovalActorUserId(actor) ??
    panic("A person removes a member from a matter");
  await runScopedWorkInTransaction({
    tx,
    organizationId,
    userId: nestedUserId,
    workspaceScope: {
      type: WORKSPACE_ACCESS_MODE.explicit,
      workspaceIds: [workspaceId],
    },
    fn: async (matterTx) => {
      await closeMemberExchanges({ ...options, tx: matterTx, nestedUserId });
    },
  });
};

/**
 * The owner connection reaches one organization's contacts per scope, so the
 * attorney references are cleared organization by organization: the one the
 * member leaves, or every organization an account being deleted belongs to.
 */
const clearContactAssignmentsByOrganization = async ({
  tx,
  scope,
  userId,
  actor,
}: ClearMemberAssignmentsOptions) => {
  if (scope.type === "workspace") {
    return;
  }
  const organizationIds =
    scope.type === "organization"
      ? [scope.organizationId]
      : (
          await tx
            .select({ organizationId: member.organizationId })
            .from(member)
            .where(eq(member.userId, userId))
        ).map((row) => brandPersistedOrganizationId(row.organizationId));
  for (const organizationId of organizationIds) {
    // db-await-in-loop: the owner policy admits one organization's contacts per scope.
    await withOwnerOrganizationScope(
      tx,
      organizationId,
      async (scopedTx) =>
        await clearMemberContactAssignments({
          tx: scopedTx,
          organizationId,
          userId,
          actor,
        }),
    );
  }
};

type ClearMemberContactAssignmentsOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  actor: MemberRemovalActor;
};

const clearMemberContactAssignments = async ({
  tx,
  organizationId,
  userId,
  actor,
}: ClearMemberContactAssignmentsOptions) => {
  const contactScope = eq(contacts.organizationId, organizationId);
  const attorneyScope = and(
    contactScope,
    or(
      eq(contacts.originatingAttorneyId, userId),
      eq(contacts.responsibleAttorneyId, userId),
    ),
  );
  const rowCount = await tx.$count(contacts, attorneyScope);
  for (
    let remaining = rowCount;
    remaining > 0;
    remaining -= LIMITS.memberRemovalCleanupBatchSize
  ) {
    // Matter creation already locks its client before organization membership.
    // Refuse writer contention instead of introducing the opposite waiting order.
    // Attorney updates preserve contact keys, so projection FK checks can retain
    // KEY SHARE while cleanup takes NO KEY UPDATE without waiting.
    const contactResult = await Result.tryPromise({
      try: async () =>
        // db-await-in-loop: drain attorney references in bounded audited batches.
        await tx
          .select({
            id: contacts.id,
            organizationId: contacts.organizationId,
            originatingAttorneyId: contacts.originatingAttorneyId,
            responsibleAttorneyId: contacts.responsibleAttorneyId,
          })
          .from(contacts)
          .where(attorneyScope)
          .orderBy(contacts.id)
          .limit(LIMITS.memberRemovalCleanupBatchSize)
          .for("no key update", { noWait: true }),
      catch: (error) => error,
    });
    if (Result.isError(contactResult)) {
      abortTransaction(
        isPgError(contactResult.error, PG_ERROR.LOCK_NOT_AVAILABLE)
          ? memberCleanupBusy()
          : contactResult.error,
      );
    }
    const contactRows = contactResult.value;
    if (contactRows.length === 0) {
      break;
    }
    // db-await-in-loop: clear the bounded attorney batch before the next read.
    await tx
      .update(contacts)
      .set({
        originatingAttorneyId: sql`CASE WHEN ${contacts.originatingAttorneyId} = ${userId} THEN NULL ELSE ${contacts.originatingAttorneyId} END`,
        responsibleAttorneyId: sql`CASE WHEN ${contacts.responsibleAttorneyId} = ${userId} THEN NULL ELSE ${contacts.responsibleAttorneyId} END`,
        updatedAt: new Date(),
      })
      .where(
        inArray(
          contacts.id,
          contactRows.map(({ id }) => id),
        ),
      );
    // db-await-in-loop: enqueue projection repairs for this bounded batch.
    await enqueueContactSearchRepairs(
      tx,
      contactRows.map(({ id }) => id),
    );
    const contactsByOrganization = Map.groupBy(
      contactRows,
      (row) => row.organizationId,
    );
    // db-await-in-loop: audit the changed contact page before consuming the next counted batch.
    await recordAuditGroups({
      tx,
      groups: [...contactsByOrganization].map(
        ([auditOrganizationId, rows]) => ({
          bindings: {
            organizationId: auditOrganizationId,
            workspaceId: null,
            ...memberRemovalAudit(actor),
          },
          events: rows.map((row) => ({
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.CONTACT,
            resourceId: row.id,
            workspaceId: null,
            changes: {
              ...(row.originatingAttorneyId === userId
                ? { originatingAttorneyId: { old: userId, new: null } }
                : {}),
              ...(row.responsibleAttorneyId === userId
                ? { responsibleAttorneyId: { old: userId, new: null } }
                : {}),
            },
            metadata: { cause: "membership_removed" },
          })),
        }),
      ),
    });
  }
};

const timeEntryApprovalScope = (scope: AssignmentScope): SQL => {
  if (scope.type === "workspace") {
    return eq(timeEntries.workspaceId, scope.workspaceId);
  }
  if (scope.type === "organization") {
    return eq(timeEntries.organizationId, scope.organizationId);
  }
  // Account erasure clears every pending approval naming the user, including
  // ones in organizations the user already left. Probing the approval-queue
  // index once per organization keeps the read off a time-entry scan.
  return sql`${timeEntries.organizationId} IN (SELECT ${organization.id} FROM ${organization})`;
};

/** The statuses in which an entry waits for its approver's decision. */
const STATUSES_BEFORE_APPROVAL = TIME_ENTRY_REVIEW_TRANSITIONS.approve.from;

type MemberOpenApprovalsOptions = {
  scope: AssignmentScope;
  userId: SafeId<"user">;
};

/**
 * The entries that wait for this person's decision. Each status has an index
 * of its own; PostgreSQL combines them for an OR, not for an IN list.
 */
export const memberOpenApprovals = ({
  scope,
  userId,
}: MemberOpenApprovalsOptions) =>
  and(
    timeEntryApprovalScope(scope),
    eq(timeEntries.approverUserId, userId),
    sql`(${sql.join(
      STATUSES_BEFORE_APPROVAL.map((status) =>
        lifecycleIs(timeEntries.status, status),
      ),
      sql` OR `,
    )})`,
  );

/**
 * Entries that wait for a decision return to the approver pool. Approval locks
 * an entry before its matter, the reverse of offboarding, so a held entry is a
 * typed busy refusal instead of a wait.
 */
const clearMemberTimeEntryApprovals = async ({
  tx,
  scope,
  userId,
  actor,
  recordAuditEvent,
}: ClearMemberAssignmentsOptions) => {
  const approvalScope = memberOpenApprovals({ scope, userId });
  const rowCount = await tx.$count(timeEntries, approvalScope);
  for (
    let remaining = rowCount;
    remaining > 0;
    remaining -= LIMITS.memberRemovalCleanupBatchSize
  ) {
    const pending = await Result.tryPromise({
      try: async () =>
        // db-await-in-loop: drain pending approvals in bounded audited batches.
        await tx
          .select({
            id: timeEntries.id,
            organizationId: timeEntries.organizationId,
            workspaceId: timeEntries.workspaceId,
          })
          .from(timeEntries)
          .where(approvalScope)
          .orderBy(timeEntries.id)
          .limit(LIMITS.memberRemovalCleanupBatchSize)
          .for("update", { noWait: true }),
      catch: (error) => error,
    });
    if (Result.isError(pending)) {
      abortTransaction(
        isPgError(pending.error, PG_ERROR.LOCK_NOT_AVAILABLE)
          ? memberCleanupBusy()
          : pending.error,
      );
    }
    const rows = pending.value;
    if (rows.length === 0) {
      break;
    }
    // db-await-in-loop: persist this bounded approval batch before the next read.
    await tx
      .update(timeEntries)
      .set({ approverUserId: null })
      .where(
        inArray(
          timeEntries.id,
          rows.map(({ id }) => id),
        ),
      );
    const byOrganization = Map.groupBy(rows, (row) => row.organizationId);
    const auditGroups = [...byOrganization].map(
      ([organizationId, grouped]) => ({
        bindings: {
          organizationId,
          workspaceId: null,
          ...memberRemovalAudit(actor),
        },
        events: grouped.map((row) => ({
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
          resourceId: row.id,
          workspaceId: row.workspaceId,
          changes: { approverUserId: { old: userId, new: null } },
          metadata: { cause: "membership_removed" },
        })),
      }),
    );
    // db-await-in-loop: audit the changed approval page before consuming the next counted batch.
    await recordAuditGroups({ tx, groups: auditGroups, recordAuditEvent });
  }
};

/** Membership loss clears user-owned request results before the roster change commits. */
const clearMemberRequestReceipts = async ({
  tx,
  scope,
  userId,
}: ClearMemberAssignmentsOptions) => {
  // Matter removal retains organization-owned coordination for other matters;
  // account erasure deletes every receipt through the user FK cascade.
  if (scope.type !== "organization") {
    return;
  }
  const { organizationId } = scope;
  await runScopedWorkInTransaction({
    tx,
    organizationId,
    userId,
    workspaceScope: { type: WORKSPACE_ACCESS_MODE.explicit, workspaceIds: [] },
    fn: async (scopedTx) => {
      const locked = await lockRequestReceiptPrincipalRows({
        tx: scopedTx,
        organizationId,
        userId,
      });
      if (locked.status === "busy") {
        abortTransaction(memberCleanupBusy());
      }
      if (locked.rows.length === 0) {
        return;
      }
      // audit: skip - the enclosing membership removal records its lifecycle audit in this transaction.
      await scopedTx.delete(requestIdempotencyReceipts).where(
        and(
          eq(requestIdempotencyReceipts.organizationId, organizationId),
          eq(requestIdempotencyReceipts.userId, userId),
          inArray(
            requestIdempotencyReceipts.id,
            locked.rows.map(({ id }) => id),
          ),
        ),
      );
    },
  });
};

/** Caller holds the departing memberships until cleanup and deletion commit. */
export const clearMemberAssignments = async (
  options: ClearMemberAssignmentsOptions,
) => {
  if (options.reassignTo === options.userId) {
    abortTransaction(
      new HandlerError({
        status: 400,
        message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
      }),
    );
  }
  await clearMemberObligationOwners(options);
  await clearMemberTaskAssignments(options);
  await clearMemberTimeEntryApprovals(options);
  await closeMemberExchangesInMatters(options);
  await clearContactAssignmentsByOrganization(options);
  await clearMemberRequestReceipts(options);
};

/** What the matters are locked for. An account's end also ends its room claims. */
type MemberCleanupReach = "membership" | "account_content";

type MemberCleanupWorkspaceOptions = {
  reach?: MemberCleanupReach;
  tx: Transaction;
  userId: SafeId<"user">;
  /** Absent for account erasure, which spans every organization. */
  organizationId?: SafeId<"organization">;
  /** The per-organization matter cap; tests lower it to reach the bound. */
  workspacesPerOrganization?: number;
};

type RoomClaimSourcesOptions = {
  tx: Transaction;
  userId: SafeId<"user">;
  reach: MemberCleanupReach;
  inOrganization: (
    column: typeof folioCollabRooms.workspaceId,
  ) => SQL | undefined;
};

/**
 * The matters whose room claims the end of this user's account releases. Its
 * caller holds the hold fences, so a claim a hold keeps now stays kept.
 */
const roomClaimSources = ({
  tx,
  userId,
  reach,
  inOrganization,
}: RoomClaimSourcesOptions) =>
  reach === "account_content"
    ? [
        () =>
          tx
            .selectDistinct({ id: folioCollabRooms.workspaceId })
            .from(folioCollabRooms)
            .where(
              and(
                accountRoomClaim(userId),
                not(folioCollabRoomHeld),
                inOrganization(folioCollabRooms.workspaceId),
              ),
            ),
      ]
    : [];

/** Offboarding stops a timer on its entry, or makes an entry of its time. */
const departingTimerMatters = ({
  tx,
  userId,
  organizationId,
}: Pick<MemberCleanupWorkspaceOptions, "tx" | "userId" | "organizationId">) => [
  () =>
    tx
      .selectDistinct({ id: timeEntries.workspaceId })
      .from(timeEntries)
      .where(
        and(
          organizationId
            ? eq(timeEntries.organizationId, organizationId)
            : undefined,
          eq(timeEntries.userId, userId),
          isNotNull(timeEntries.timerStartedAt),
          isNull(timeEntries.timerStoppedAt),
          isNotNull(timeEntries.workspaceId),
        ),
      ),
  () =>
    tx
      .selectDistinct({ id: timeTimers.workspaceId })
      .from(timeTimers)
      .where(
        and(
          // The index starts with the organization.
          organizationId
            ? eq(timeTimers.organizationId, organizationId)
            : inArray(
                timeTimers.organizationId,
                tx
                  .select({ id: member.organizationId })
                  .from(member)
                  .where(eq(member.userId, userId)),
              ),
          eq(timeTimers.userId, userId),
          isNotNull(timeTimers.workspaceId),
        ),
      ),
];

/**
 * Every matter in which removal changes a row of this user: memberships,
 * assignments, owned obligations, lead, pending approvals, runs they started
 * or authored, and their open exchanges. Removal locks exactly these matters,
 * so unrelated matters of the organization keep accepting writes.
 */
export const selectMemberCleanupWorkspaceIds = async ({
  tx,
  userId,
  organizationId,
  workspacesPerOrganization = LIMITS.workspacesCount,
  reach = "membership",
}: MemberCleanupWorkspaceOptions): Promise<SafeId<"workspace">[]> => {
  const organizationWorkspaces = organizationId
    ? tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.organizationId, organizationId))
    : undefined;
  const inOrganization = (
    column:
      | typeof workspaceMembers.workspaceId
      | typeof taskAssignees.workspaceId
      | typeof workObligations.workspaceId
      | typeof flowRuns.workspaceId
      | typeof desktopEditSessions.workspaceId
      | typeof desktopEditHandoffs.workspaceId
      | typeof folioCollabRooms.workspaceId
      | typeof pdfSigningSessions.workspaceId,
  ) =>
    organizationWorkspaces
      ? inArray(column, organizationWorkspaces)
      : undefined;
  const now = new Date();
  const sources = [
    () =>
      tx
        .select({ id: workspaceMembers.workspaceId })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.userId, userId),
            inOrganization(workspaceMembers.workspaceId),
          ),
        ),
    () =>
      tx
        .selectDistinct({ id: taskAssignees.workspaceId })
        .from(taskAssignees)
        .where(
          and(
            eq(taskAssignees.userId, userId),
            inOrganization(taskAssignees.workspaceId),
          ),
        ),
    () =>
      tx
        .selectDistinct({ id: workObligations.workspaceId })
        .from(workObligations)
        .where(
          and(
            eq(workObligations.ownerUserId, userId),
            inArray(workObligations.status, [
              WORK_OBLIGATION_STATUS.ACTIVE,
              WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
            ]),
            inOrganization(workObligations.workspaceId),
          ),
        ),
    () =>
      tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.leadUserId, userId),
            organizationId
              ? eq(workspaces.organizationId, organizationId)
              : undefined,
          ),
        ),
    () =>
      tx
        .selectDistinct({ id: timeEntries.workspaceId })
        .from(timeEntries)
        .where(
          and(
            memberOpenApprovals({
              scope: organizationId
                ? { type: "organization", organizationId }
                : { type: "account" },
              userId,
            }),
            isNotNull(timeEntries.workspaceId),
          ),
        ),
    ...departingTimerMatters({
      tx,
      userId,
      ...(organizationId !== undefined && { organizationId }),
    }),
    () =>
      tx
        .selectDistinct({ id: flowRuns.workspaceId })
        .from(flowRuns)
        .leftJoin(
          flowDefinitions,
          eq(flowDefinitions.id, flowRuns.definitionId),
        )
        .where(
          and(
            inOrganization(flowRuns.workspaceId),
            inArray(flowRuns.status, ["pending", "running", "awaiting_review"]),
            or(
              sql`${flowRuns.triggerSource}->>'userId' = ${userId}`,
              and(
                sql`${flowRuns.triggerSource}->>'type' <> 'manual'`,
                eq(flowDefinitions.createdByUserId, userId),
              ),
            ),
          ),
        ),
    () =>
      tx
        .selectDistinct({ id: desktopEditSessions.workspaceId })
        .from(desktopEditSessions)
        .where(
          and(
            or(
              eq(desktopEditSessions.createdBy, userId),
              eq(desktopEditSessions.takeoverRequestedBy, userId),
            ),
            lifecycleIs(desktopEditSessions.status, "open"),
            inOrganization(desktopEditSessions.workspaceId),
          ),
        ),
    () =>
      tx
        .selectDistinct({ id: desktopEditHandoffs.workspaceId })
        .from(desktopEditHandoffs)
        .where(
          and(
            eq(desktopEditHandoffs.createdBy, userId),
            sql`${desktopEditHandoffs.expiresAt} > ${now}`,
            inOrganization(desktopEditHandoffs.workspaceId),
          ),
        ),
    () =>
      tx
        .selectDistinct({ id: pdfSigningSessions.workspaceId })
        .from(pdfSigningSessions)
        .where(
          and(
            eq(pdfSigningSessions.createdBy, userId),
            eq(pdfSigningSessions.status, "open"),
            inOrganization(pdfSigningSessions.workspaceId),
          ),
        ),
    ...roomClaimSources({ tx, userId, reach, inOrganization }),
  ];
  // Every organization holds at most its matter cap, so the bound is that cap
  // once per organization whose matters this cleanup changes: one for
  // organization removal, every such organization (current or already left)
  // for account erasure.
  const affectedWorkspaceIds = sql`(${sql.join(
    sources.map((source) => source().getSQL()),
    sql` UNION `,
  )})`;
  const affectedWorkspaces = inArray(workspaces.id, affectedWorkspaceIds);
  const organizationCount = organizationId
    ? 1
    : await tx.$count(
        organization,
        inArray(
          organization.id,
          tx
            .selectDistinct({ id: workspaces.organizationId })
            .from(workspaces)
            .where(affectedWorkspaces),
        ),
      );
  const bound = workspacesPerOrganization * Math.max(organizationCount, 1);
  const rows = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(affectedWorkspaces)
    .orderBy(workspaces.id)
    .limit(bound + 1);
  const ids = new Set(rows.map(({ id }) => id));
  if (ids.size > bound) {
    abortTransaction(
      new HandlerError({
        status: 400,
        message: "Workspaces limit reached",
      }),
    );
  }
  return [...ids].toSorted();
};

type WorkInChatsOptions = {
  organizationIds: readonly SafeId<"organization">[];
  userId: SafeId<"user">;
};

/**
 * The chats other people own in which this person has queued messages or an
 * unsettled turn, as a select of ids. Whoever queues takes their own
 * membership first, so once a departure holds it no chat joins by a queued
 * message; a turn sent directly may still add one.
 */
const othersChatsWithWorkOf = ({
  organizationIds,
  userId,
}: WorkInChatsOptions): SQL => sql`(
    SELECT ct.id FROM ${chatThreads} ct
    WHERE ct.user_id <> ${userId} AND ct.id IN (
      SELECT ${chatQueuedMessages.threadId} FROM ${chatQueuedMessages}
      WHERE ${chatQueuedMessages.userId} = ${userId}
        AND ${inArray(chatQueuedMessages.organizationId, [...organizationIds])}
      UNION ALL
      SELECT ${chatTurns.threadId} FROM ${chatTurns}
      WHERE ${chatTurns.userId} = ${userId}
        AND ${lifecycleIn(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES)}
        AND ${inArray(chatTurns.organizationId, [...organizationIds])}
    )
  )`;

type LockedMemberships = {
  organizationIds: readonly SafeId<"organization">[];
};

/**
 * Refuses when the account joined an organization after its locks were taken:
 * its work there would end without them. The retry locks that one as well.
 */
export const refuseUnlockedMemberships = (
  locked: LockedMemberships,
  current: LockedMemberships,
): void => {
  const lockedIds = new Set(locked.organizationIds);
  if (current.organizationIds.some((id) => !lockedIds.has(id))) {
    abortTransaction(memberCleanupBusy());
  }
};

/** Holds chats without waiting, or refuses for a retry. */
const tryLockChats = async (tx: Transaction, threadIds: SQL): Promise<void> => {
  const chats = await Result.tryPromise({
    try: async () => await lockChatThreadsNoWaitOnTx({ threadIds, tx }),
    catch: (error) => error,
  });
  if (Result.isError(chats)) {
    abortTransaction(
      isPgError(chats.error, PG_ERROR.LOCK_NOT_AVAILABLE)
        ? memberCleanupBusy()
        : chats.error,
    );
  }
};

const tryLockMatters = async (
  tx: Transaction,
  workspaceIds: readonly SafeId<"workspace">[],
): Promise<void> => {
  for (const id of workspaceIds) {
    // db-await-in-loop: try each affected matter in ascending id order.
    await tryLockMemberCleanupWorkspace(tx, id);
  }
};

/** What the sweep of a deleted account holds: the fence and these matters. */
export type DeletedAccountLocks = {
  organizationId: SafeId<"organization">;
  matterIds: ReadonlySet<SafeId<"workspace">>;
};

/**
 * The locks under which a deleted account's kept content in one organization
 * is deleted: the chat egress fence, the chats, then the matters, in the
 * order of the erasure and without waiting. The erasure left no membership,
 * assignment or timer, so only the matters its content is in are locked. A
 * row that is moved to another one afterwards refuses its delete.
 */
export const tryLockDeletedAccountContent = async (
  tx: Transaction,
  account: AccountContentScope,
): Promise<DeletedAccountLocks> => {
  const egress = await withAggregateLock({
    aggregate: "chatOwnerStoredContentEgress",
    id: account,
    tx,
    wait: "nowait",
  });
  if (egress.status === "busy") {
    abortTransaction(memberCleanupBusy());
  }
  await tryLockChats(
    tx,
    accountContentChatIds(account.userId, account.organizationId),
  );
  const matterIds = await readAccountContentMatterIds(tx, account);
  await tryLockMatters(tx, matterIds);
  return {
    organizationId: account.organizationId,
    matterIds: new Set(matterIds),
  };
};

/**
 * Account erasure tries the time policies of the account's organizations, then
 * the account's chat egress fences, then holds the
 * user's organization memberships, then every matter it changes without
 * waiting: organization removal and grants take a matter before a membership,
 * so a busy fence or matter is a typed retryable refusal rather than an
 * inverted wait. Re-entrant: a caller that already holds the prefix takes
 * nothing new.
 */
export const tryLockAccountMemberCleanup = async (
  tx: Transaction,
  userId: SafeId<"user">,
): Promise<LockedMemberships> => {
  const organizationIds = (
    await tx
      .selectDistinct({ organizationId: member.organizationId })
      .from(member)
      .where(eq(member.userId, userId))
  ).map((row) => brandPersistedOrganizationId(row.organizationId));
  // Whoever records time holds the policy while it waits for the timers, and
  // an organization's deletion holds its row while it reaches for the rest.
  if (
    (await lockDepartingTimePolicies({
      tx,
      organizationIds,
      wait: "nowait",
    })) === "busy"
  ) {
    abortTransaction(memberCleanupBusy());
  }
  // Chat egress fences precede every membership row lock; a compaction in
  // flight for any of the account's organizations is a busy refusal.
  if (
    (await tryLockAccountChatOwnerStoredContentTransitionsOnTx(tx, userId)) ===
    "busy"
  ) {
    abortTransaction(memberCleanupBusy());
  }
  // The account's timers precede its memberships and matters, as in timer
  // writes and organization removal.
  const timers = await tryLockDepartingTimerOwner(tx, {
    organizationIds,
    userId,
  });
  if (timers === "busy") {
    abortTransaction(memberCleanupBusy());
  }
  await tx
    .select({ id: member.id })
    .from(member)
    .where(eq(member.userId, userId))
    .for("update");
  // After the memberships, which a chat's writer locks before the chat, and
  // before the matters.
  const contentChats = accountContentChatIds(userId);
  await tryLockChats(
    tx,
    organizationIds.length === 0
      ? contentChats
      : sql`(${contentChats} UNION ${othersChatsWithWorkOf({ organizationIds, userId })})`,
  );
  await tryLockMatters(
    tx,
    await selectMemberCleanupWorkspaceIds({
      tx,
      userId,
      reach: "account_content",
    }),
  );
  // Delegation locks a requested matter membership before its obligation.
  // Holding the departing memberships first makes a concurrent delegation
  // either land before cleanup or observe the deletion.
  await tx
    .select({ id: workspaceMembers.id })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.userId, userId))
    .for("update");
  return { organizationIds };
};

/**
 * Timer-owner/user locks precede these matter locks, just as in timer writes.
 * Only the matters removal changes are locked: every key together, then the
 * rows in ascending id order.
 */
const lockMemberCleanupWorkspaces = async (
  options: MemberCleanupWorkspaceOptions,
) => {
  const ids = await selectMemberCleanupWorkspaceIds(options);
  await lockWorkspaceLifecycles(options.tx, ids);
  for (const id of ids) {
    // db-await-in-loop: workspace precedes all workflow/member/obligation/entity rows.
    await options.tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, id))
      .for("update");
  }
  retainMatterRows(options.tx, ids);
  return ids;
};

type RemoveOrganizationMemberOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  memberId: string;
  userId: SafeId<"user">;
  actor: MemberRemovalActor;
  reassignTo?: SafeId<"user"> | undefined;
};

const cancelMemberFlowRuns = async ({
  tx,
  organizationId,
  userId,
  actor,
}: RemoveOrganizationMemberOptions) => {
  // Workspace locks precede run, step, obligation and entity cleanup.
  const affectedWorkspaceIds = tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.organizationId, organizationId));
  const runScope = and(
    inArray(flowRuns.workspaceId, affectedWorkspaceIds),
    inArray(flowRuns.status, ["pending", "running", "awaiting_review"]),
    or(
      sql`${flowRuns.triggerSource}->>'userId' = ${userId}`,
      and(
        sql`${flowRuns.triggerSource}->>'type' <> 'manual'`,
        eq(flowDefinitions.createdByUserId, userId),
      ),
    ),
  );
  const pendingRuns = tx
    .select({ id: flowRuns.id })
    .from(flowRuns)
    .leftJoin(flowDefinitions, eq(flowDefinitions.id, flowRuns.definitionId))
    .where(runScope);
  const rowCount = await tx.$count(pendingRuns.as("pending_runs"));
  for (
    let remaining = rowCount;
    remaining > 0;
    remaining -= LIMITS.memberRemovalCleanupBatchSize
  ) {
    // db-await-in-loop: cancel bounded run batches while holding the workspace prefix.
    const runs = await tx
      .select({
        id: flowRuns.id,
        workspaceId: flowRuns.workspaceId,
        status: flowRuns.status,
      })
      .from(flowRuns)
      .leftJoin(flowDefinitions, eq(flowDefinitions.id, flowRuns.definitionId))
      .where(runScope)
      .orderBy(flowRuns.id)
      .limit(LIMITS.memberRemovalCleanupBatchSize)
      .for("update", { of: flowRuns });
    if (runs.length === 0) {
      break;
    }
    if (runs.length > 0) {
      const runIds = runs.map(({ id }) => id);
      // db-await-in-loop: lock each batch of steps after its run locks.
      const steps = await tx
        .select({
          id: flowRunSteps.id,
          runId: flowRunSteps.runId,
          status: flowRunSteps.status,
        })
        .from(flowRunSteps)
        .where(inArray(flowRunSteps.runId, runIds))
        .orderBy(flowRunSteps.runId, flowRunSteps.index)
        .limit(runIds.length * MAX_FLOW_STEPS)
        .for("update");
      const recordAuditEvent = createBackgroundAuditRecorder({
        organizationId,
        workspaceId: null,
        ...memberRemovalAudit(actor),
      });
      const activeSteps = steps.filter(
        ({ status }) =>
          status === "pending" ||
          status === "running" ||
          status === "awaiting_review",
      );
      // db-await-in-loop: transition held runs and steps before consuming the next counted batch.
      const changed = await transitionBatch({
        tx,
        spec: TRANSITIONS.flowRuns,
        ids: runIds,
        options: {
          from: ["pending", "running", "awaiting_review"],
          to: "cancelled",
          set: { finishedAt: new Date() },
        },
        recordTransitionAuditEvent: async (auditTx, rows) => {
          const changedIds = new Set(rows.map(({ id }) => id));
          const changedRuns = runs.filter(({ id }) => changedIds.has(id));
          const changedSteps = await transitionBatch({
            tx: auditTx,
            spec: TRANSITIONS.flowRunSteps,
            ids: activeSteps
              .filter(({ runId }) => changedIds.has(runId))
              .map(({ id }) => id),
            options: {
              from: ["pending", "running", "awaiting_review"],
              to: "skipped",
              set: { finishedAt: new Date() },
            },
            recordTransitionAuditEvent: async (stepTx, stepRows) => {
              const stepIds = new Set(stepRows.map(({ id }) => id));
              const runById = new Map(changedRuns.map((run) => [run.id, run]));
              await recordAuditEvent(
                stepTx,
                activeSteps
                  .filter(({ id }) => stepIds.has(id))
                  .map((step) => {
                    const run = runById.get(step.runId);
                    if (run === undefined) {
                      panic("A transitioned step must belong to a held run");
                    }
                    return {
                      action: AUDIT_ACTION.UPDATE,
                      resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
                      resourceId: run.id,
                      workspaceId: run.workspaceId,
                      changes: {
                        stepStatus: { old: step.status, new: "skipped" },
                      },
                      metadata: {
                        cause: "membership_removed",
                        stepId: step.id,
                      },
                    };
                  }),
              );
            },
          });
          if (changedSteps.length !== activeSteps.length) {
            panic("Locked flow steps changed during member removal");
          }
          await recordAuditEvent(
            auditTx,
            changedRuns.map((run) => ({
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
              resourceId: run.id,
              workspaceId: run.workspaceId,
              changes: { status: { old: run.status, new: "cancelled" } },
              metadata: { cause: "membership_removed" },
            })),
          );
        },
      });
      if (changed.length !== runs.length) {
        panic("Locked flow runs changed during member removal");
      }
    }
  }
};

type LockOrganizationCleanupWorkspacesOptions = Pick<
  RemoveOrganizationMemberOptions,
  "tx" | "organizationId" | "userId" | "reassignTo"
>;

const lockOrganizationCleanupWorkspaces = async ({
  tx,
  organizationId,
  userId,
  reassignTo,
}: LockOrganizationCleanupWorkspacesOptions) => {
  const locked = await lockMemberCleanupWorkspaces({
    tx,
    userId,
    organizationId,
  });
  // Existing promotion takes workspace -> organization membership.
  await tx
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, organizationId),
        inArray(member.userId, reassignTo ? [userId, reassignTo] : [userId]),
      ),
    )
    .orderBy(member.userId)
    .limit(reassignTo ? 2 : 1)
    .for("update");
  // A chat's writer takes its membership, then the chat, then the matter. The
  // held membership lets no message of theirs join a queue, and not waiting for the
  // chat closes no cycle with a writer that waits for one of these matters.
  await tryLockChats(
    tx,
    othersChatsWithWorkOf({ organizationIds: [organizationId], userId }),
  );
  // A grant that held its matter before this membership lock may have
  // committed meanwhile; the held membership refuses every later one.
  const current = (
    await selectMemberCleanupWorkspaceIds({
      tx,
      userId,
      organizationId,
    })
  ).map((id) => ({ id }));
  const lockedIds = new Set(locked);
  for (const { id } of current) {
    if (lockedIds.has(id)) {
      continue;
    }
    // db-await-in-loop: newly affected matters cannot invert held membership locks.
    await tryLockMemberCleanupWorkspace(tx, id);
  }
  if (current.length > 0) {
    await tx
      .select({ id: workspaceMembers.id })
      .from(workspaceMembers)
      .where(
        and(
          inArray(
            workspaceMembers.workspaceId,
            current.map(({ id }) => id),
          ),
          inArray(
            workspaceMembers.userId,
            reassignTo ? [userId, reassignTo] : [userId],
          ),
        ),
      )
      .orderBy(workspaceMembers.workspaceId, workspaceMembers.userId)
      .limit(current.length * (reassignTo ? 2 : 1))
      .for("update");
  }
};

type CancelMemberDesktopSessionsOptions = Pick<
  RemoveOrganizationMemberOptions,
  "tx" | "organizationId" | "userId" | "actor"
>;

type ClosedEdit = Pick<
  typeof desktopEditSessions.$inferSelect,
  keyof ReturnType<typeof desktopEditClosureColumns>
>;

// Only the remover can distinguish an involuntary revocation from leaving.
// The checkpoint must come from the locked row or the UPDATE that closed it.
export const memberEditClosure = ({
  tx,
  organizationId,
  userId,
  actor,
  closedAt,
}: CancelMemberDesktopSessionsOptions & { closedAt: Date }) => {
  const status =
    memberRemovalActorUserId(actor) === userId ? "cancelled" : "revoked";
  return {
    status,
    closedAt,
    closeReason: status === "revoked" ? "access_removed" : null,
    columns: desktopEditClosureColumns(),
    // Also for an edit its author left behind: nobody recovers it, but its
    // file must not stay stored for good.
    scheduleCleanup: async (sessions: readonly ClosedEdit[]) => {
      await scheduleDesktopEditCheckpointCleanup(tx, {
        now: closedAt,
        sessions: sessions.map((edit) => ({ ...edit, organizationId })),
      });
    },
  } as const;
};

const cancelMemberDesktopSessions = async ({
  tx,
  organizationId,
  userId,
  actor,
}: CancelMemberDesktopSessionsOptions) => {
  const affectedWorkspaceIds = tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.organizationId, organizationId));
  const desktopScope = and(
    inArray(desktopEditSessions.workspaceId, affectedWorkspaceIds),
    eq(desktopEditSessions.createdBy, userId),
    lifecycleIs(desktopEditSessions.status, "open"),
  );
  const closure = memberEditClosure({
    tx,
    organizationId,
    userId,
    actor,
    closedAt: new Date(),
  });
  for (;;) {
    // db-await-in-loop: each transition removes the locked page from the open set.
    const page = await lockMemberDesktopEditPage(tx, desktopScope);
    const sessions = page.type === "complete" ? page.rows : page.shown;
    if (sessions.length === 0) {
      break;
    }
    // db-await-in-loop: transition and audit the held desktop page before locking the next page.
    const changed = await transitionBatch({
      tx,
      spec: TRANSITIONS.desktopEditSessions,
      ids: sessions.map(({ id }) => id),
      options: {
        from: ["open"],
        to: closure.status,
        set: {
          closedAt: closure.closedAt,
          closeReason: closure.closeReason,
        },
      },
      recordTransitionAuditEvent: async (auditTx, rows) => {
        const ids = new Set(rows.map(({ id }) => id));
        const closed = sessions.filter(({ id }) => ids.has(id));
        await closure.scheduleCleanup(closed);
        await recordMemberSessionTransitions({
          status: closure.status,
          tx: auditTx,
          actor,
          userId,
          resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
          rows: closed.map((row) => ({
            id: row.id,
            workspaceId: row.workspaceId,
            organizationId,
          })),
        });
      },
    });
    if (changed.length !== sessions.length) {
      panic("Locked desktop sessions changed during member removal");
    }
    if (page.type === "complete") {
      break;
    }
  }
};

type ClearMemberScopedDataOptions = Pick<
  RemoveOrganizationMemberOptions,
  "tx" | "organizationId" | "userId" | "memberId"
> & { recordAuditEvent: AuditRecorder };

/**
 * The member's desktop runners, on the owner connection the runner tables
 * admit. Runners go first, as a session claim locks a runner before its
 * runs, so the two never wait on each other; their runs cascade, and the
 * runs are then deleted by name too, since each keeps its output key.
 * Queued commands, events and folder restores cascade, and an open runner
 * socket closes on its next heartbeat.
 */
const clearMemberDesktopRunners = async ({
  tx,
  organizationId,
  userId,
  memberId,
  recordAuditEvent,
}: ClearMemberScopedDataOptions) => {
  await tx
    .delete(desktopRunners)
    .where(
      and(
        eq(desktopRunners.organizationId, organizationId),
        eq(desktopRunners.userId, userId),
      ),
    );
  await tx
    .delete(desktopRunnerRuns)
    .where(
      and(
        eq(desktopRunnerRuns.organizationId, organizationId),
        eq(desktopRunnerRuns.userId, userId),
      ),
    );
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    metadata: { change: "member-desktop-runners-cleared", memberId, userId },
  });
};

const clearMemberScopedData = async (options: ClearMemberScopedDataOptions) => {
  const { tx, organizationId, userId, memberId, recordAuditEvent } = options;
  await clearMemberDesktopRunners(options);
  await runScopedWorkInTransaction({
    tx,
    organizationId,
    userId,
    workspaceScope: { type: WORKSPACE_ACCESS_MODE.explicit, workspaceIds: [] },
    fn: async (scopedTx) => {
      const clearedPresence = scopedTx.$with("cleared_presence").as(
        scopedTx
          .delete(desktopPresence)
          .where(
            and(
              eq(desktopPresence.organizationId, organizationId),
              eq(desktopPresence.userId, userId),
            ),
          )
          .returning({ userId: desktopPresence.userId }),
      );
      // The member's phones in this organization, with the keys their Lock
      // Screen buttons act with.
      const clearedPhones = scopedTx.$with("cleared_phones").as(
        scopedTx
          .delete(timerActivityDevices)
          .where(
            and(
              eq(timerActivityDevices.organizationId, organizationId),
              eq(timerActivityDevices.userId, userId),
            ),
          )
          .returning({ userId: timerActivityDevices.userId }),
      );
      await scopedTx
        .with(clearedPresence, clearedPhones)
        .delete(billingDraftUserSettings)
        .where(
          and(
            eq(billingDraftUserSettings.organizationId, organizationId),
            eq(billingDraftUserSettings.userId, userId),
          ),
        );
      await recordAuditEvent(scopedTx, [
        {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: organizationId,
          metadata: {
            change: "member-billing-draft-settings-cleared",
            memberId,
            userId,
          },
        },
        {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: organizationId,
          metadata: { change: "member-presence-cleared", memberId, userId },
        },
      ]);
    },
  });
};

type ClearMemberConnectorAuthorizationOptions = Pick<
  RemoveOrganizationMemberOptions,
  "tx" | "organizationId" | "userId"
> & { recordAuditEvent: AuditRecorder };

/**
 * Ends what a departing member left in flight in threads other members own
 * (their queued messages, their unsettled turn), thread by thread, through
 * the routine every lost co-working ends by. The departure holds those
 * threads since it took the membership, or is refused for a retry. Runs on the
 * offboarding's own connection, which every row policy admits.
 */
export const endMemberCoworkOnTx = async ({
  tx,
  pings,
  organizationId,
  recordAuditEvent,
  userId,
}: {
  tx: Transaction;
  /** Rung once the departure's transaction has ended. */
  pings: ChatRunPings;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  userId: SafeId<"user">;
}) => {
  const threads = await tx
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(
      inArray(
        chatThreads.id,
        othersChatsWithWorkOf({ organizationIds: [organizationId], userId }),
      ),
    );
  // A turn that started since the removal took their chats: the removal is
  // tried again, and finds it.
  if (
    !holdsChatThreadRows(
      tx,
      threads.map(({ id }) => id),
    )
  ) {
    abortTransaction(memberCleanupBusy());
  }
  // The order every departure takes chats in.
  for (const { id: threadId } of threads.toSorted((a, b) =>
    compareCodeUnit(a.id, b.id),
  )) {
    // db-await-in-loop: one thread at a time, under its own lock and queue order
    const ended = await endInFlightCoworkOnTx({
      of: { type: "member", userId },
      organizationId,
      pings,
      threadId,
      tx,
    });
    // What it ended is recorded, as a share change records it.
    if (ended.queuedMessageIds.length > 0 || ended.turn.type !== "none") {
      // db-await-in-loop: one entry per thread whose work ended, beside that thread's own cleanup
      await recordAuditEvent(
        tx,
        coworkEndedAuditEvent({ ended, threadId, userId }),
      );
    }
  }
};

const clearMemberConnectorAuthorization = async ({
  tx,
  organizationId,
  userId,
  recordAuditEvent,
}: ClearMemberConnectorAuthorizationOptions) => {
  // The connections and their OAuth states are credentials:
  // `removeOrganizationMemberWithAuthArtifacts` revokes them later in this
  // transaction.
  // What they sent, or may have, stays with its chat, held or not; what never
  // left goes.
  await tx
    .delete(outboundActions)
    .where(
      and(
        eq(outboundActions.organizationId, organizationId),
        eq(outboundActions.userId, userId),
        inArray(outboundActions.status, NEVER_SENT_OUTBOUND_ACTION_STATUSES),
        not(outboundActionHeld),
      ),
    );
  // What they left in flight in threads other members own and shared with
  // them (queued messages, an unsettled turn) ends by the same routine as
  // leaving, before the shares that let them write go.
  await withChatRunPings(
    async (pings) =>
      await endMemberCoworkOnTx({
        tx,
        pings,
        organizationId,
        recordAuditEvent,
        userId,
      }),
  );
  // The member's own chat settings: tool grants, what their agents may do
  // without asking, limit reminders, browser site approvals and the agent's
  // notes about websites. Also every share of
  // another member's thread that names them, so rejoining the organization
  // restores none of it, with their own read markers and pins of such
  // threads; shares they made of their own threads stay with those threads.
  // These deletes are independent. PostgreSQL runs each modifying CTE
  // once even when the final delete matches no rows.
  const clearedSettings = [];
  for (const table of [
    chatToolGrants,
    chatAgentPermissions,
    chatLimitReminders,
    chatBrowserSiteNotes,
    chatThreadShares,
    chatThreadReaderStates,
  ] as const) {
    clearedSettings.push(
      tx.$with(`cleared_setting_${clearedSettings.length}`).as(
        tx
          .delete(table)
          .where(
            and(
              eq(table.organizationId, organizationId),
              eq(table.userId, userId),
            ),
          )
          .returning({ userId: table.userId }),
      ),
    );
  }
  const [tools, agents, reminders, notes, shares, readers] = clearedSettings;
  if (
    !tools ||
    !agents ||
    !reminders ||
    !notes ||
    !shares ||
    !readers ||
    clearedSettings.length !== 6
  ) {
    panic("Every member setting must have a clearing CTE");
  }
  await tx
    .with(tools, agents, reminders, notes, shares, readers)
    .delete(chatBrowserSiteGrants)
    .where(
      and(
        eq(chatBrowserSiteGrants.organizationId, organizationId),
        eq(chatBrowserSiteGrants.userId, userId),
      ),
    );
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    metadata: { change: "member-connector-authorization-cleared", userId },
  });
};

type ValidateOrganizationReassignmentOptions = Pick<
  RemoveOrganizationMemberOptions,
  "tx" | "organizationId" | "userId"
> & { reassignTo: SafeId<"user"> };

const validateOrganizationReassignment = async ({
  tx,
  organizationId,
  userId,
  reassignTo,
}: ValidateOrganizationReassignmentOptions) => {
  const replacement = await tx
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.userId, reassignTo),
      ),
    );
  if (reassignTo === userId || replacement.length === 0) {
    abortTransaction(
      new HandlerError({
        status: 400,
        message: "User is not a member of this organization",
      }),
    );
  }
};

export const clearPersonalDesktopData = async (
  tx: Transaction,
  userId: SafeId<"user">,
  scope: Exclude<AssignmentScope, { type: "workspace" }>,
) => {
  // Clear both private desktop datasets in one round trip. PostgreSQL runs
  // a data-modifying CTE even when its output is not read.
  // audit: skip - the enclosing member removal or account deletion records the erasure in this transaction.
  const clearedPins = tx.$with("cleared_member_pins").as(
    tx
      .delete(clipboardPinEnvelopes)
      .where(
        and(
          scope.type === "organization"
            ? eq(clipboardPinEnvelopes.organizationId, scope.organizationId)
            : undefined,
          eq(clipboardPinEnvelopes.userId, userId),
        ),
      )
      .returning({ userId: clipboardPinEnvelopes.userId }),
  );
  await tx
    .with(clearedPins)
    .delete(dictationLearnedFixes)
    .where(
      and(
        scope.type === "organization"
          ? eq(dictationLearnedFixes.organizationId, scope.organizationId)
          : undefined,
        eq(dictationLearnedFixes.userId, userId),
      ),
    );
};

/**
 * Better Auth's permission/owner checks precede this transactional operation.
 * The membership row, its credentials and every assignment leave in the
 * caller's one transaction.
 */
export const removeOrganizationMemberInTransaction = async (
  tx: Transaction,
  {
    organizationId,
    memberId,
    userId,
    actor,
    reassignTo,
  }: Omit<RemoveOrganizationMemberOptions, "tx">,
) => {
  // Before the first row of the member: the signing sessions a hold retains
  // stay. The policy comes before the timers it records.
  if (
    (await shareDepartingOrganizationFence({ tx, organizationId })) ===
      "busy" ||
    (await lockDepartingTimePolicies({
      tx,
      organizationIds: [organizationId],
      wait: "block",
    })) === "busy"
  ) {
    abortTransaction(memberCleanupBusy());
  }
  await lockChatOwnerStoredContentTransitionOnTx(tx, {
    organizationId,
    userId,
  });
  const timerClose = await closeRemovedMemberActiveTimer({
    organizationId,
    tx,
    userId,
    lockWorkspaces: async (transaction) =>
      await lockOrganizationCleanupWorkspaces({
        tx: transaction,
        organizationId,
        userId,
        reassignTo,
      }),
  });
  if (Result.isError(timerClose)) {
    abortTransaction(timerClose.error);
  }
  if (reassignTo) {
    await validateOrganizationReassignment({
      tx,
      organizationId,
      userId,
      reassignTo,
    });
  }
  // Workspace locks precede run, step, obligation and entity cleanup.
  await cancelMemberFlowRuns({
    tx,
    organizationId,
    memberId,
    userId,
    actor,
    reassignTo,
  });
  await clearMemberAssignments({
    tx,
    scope: { type: "organization", organizationId },
    userId,
    actor,
    reassignTo,
  });
  await tx
    .update(workspaces)
    .set({ leadUserId: null })
    .where(
      and(
        eq(workspaces.organizationId, organizationId),
        eq(workspaces.leadUserId, userId),
      ),
    );
  await cancelMemberDesktopSessions({
    tx,
    organizationId,
    userId,
    actor,
  });
  const recordAuditEvent = createBackgroundAuditRecorder({
    organizationId,
    workspaceId: null,
    ...memberRemovalAudit(actor),
  });
  await clearMemberScopedData({
    tx,
    organizationId,
    userId,
    memberId,
    recordAuditEvent,
  });
  // One statement: PostgreSQL runs a data-modifying CTE even when its output
  // is not read. The entries go after it: a write in progress holds the owner.
  const clearedMarks = tx.$with("cleared_search_marks").as(
    tx
      .delete(searchHistoryTombstones)
      .where(
        and(
          eq(searchHistoryTombstones.organizationId, organizationId),
          eq(searchHistoryTombstones.userId, userId),
        ),
      )
      .returning({ userId: searchHistoryTombstones.userId }),
  );
  await tx
    .with(clearedMarks)
    .delete(searchHistoryOwners)
    .where(
      and(
        eq(searchHistoryOwners.organizationId, organizationId),
        eq(searchHistoryOwners.userId, userId),
      ),
    );
  await tx
    .delete(searchHistoryEntries)
    .where(
      and(
        eq(searchHistoryEntries.organizationId, organizationId),
        eq(searchHistoryEntries.userId, userId),
      ),
    );
  await clearPersonalDesktopData(tx, userId, {
    type: "organization",
    organizationId,
  });
  await clearMemberConnectorAuthorization({
    tx,
    organizationId,
    userId,
    recordAuditEvent,
  });
  await tx
    .delete(invitation)
    .where(
      and(
        eq(invitation.organizationId, organizationId),
        eq(invitation.inviterId, userId),
        eq(invitation.status, "pending"),
      ),
    );

  await tx
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.userId, userId),
        inArray(
          workspaceMembers.workspaceId,
          tx
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.organizationId, organizationId)),
        ),
      ),
    );
  await clearOrganizationCorrespondenceAssignments({
    tx,
    organizationId,
    userId,
  });
  if (actor.type === "leaving-member") {
    // The revocation below deletes every session active in this organization.
    // The one the member leaves from stays signed in, without an organization.
    // Another tab may have switched it meanwhile: the update matches only the
    // organization being left, so a new selection is kept.
    await tx
      .update(session)
      .set({ activeOrganizationId: null })
      .where(
        and(
          eq(session.id, actor.sessionId),
          eq(session.userId, userId),
          eq(session.activeOrganizationId, organizationId),
        ),
      );
  }
  await removeOrganizationMemberWithAuthArtifacts(tx, {
    memberId,
    organizationId,
    userId,
  });
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    metadata: { change: membershipEndChange(actor), memberId, userId },
  });
};

/** How removal treats a column that names the departing member. */
export type MemberCleanupDisposition =
  /** The row is deleted, cancelled or expired, or the column is nulled. */
  | "cleared"
  /** Open work moves to `reassign_to` when given, otherwise it is cleared. */
  | "reassigned";

/**
 * Every column organization removal changes for the departing member, in this
 * module or in the credential revocation it runs in the same transaction. The
 * schema coverage guard derives its census from this list. Annotated rather
 * than `as const`: a literal tuple of every column type is a union the
 * type-aware lint cannot represent (TS2590).
 */
export const ORGANIZATION_MEMBER_CLEANUP_COLUMNS: readonly (readonly [
  PgColumn,
  MemberCleanupDisposition,
])[] = [
  [billingDraftUserSettings.userId, "cleared"],
  [requestIdempotencyReceipts.userId, "cleared"],
  [requestIdempotencyReceipts.responseBody, "cleared"],
  // The composite membership foreign key cascades on member deletion.
  [agentSkillGrants.organizationId, "cleared"],
  [agentSkillGrants.granteeUserId, "cleared"],
  [agentSkillLawMemberSettings.organizationId, "cleared"],
  [agentSkillLawMemberSettings.userId, "cleared"],
  [organizationGroupMembers.organizationId, "cleared"],
  [organizationGroupMembers.userId, "cleared"],
  [member.userId, "cleared"],
  [desktopPresence.userId, "cleared"],
  [timerActivityDevices.userId, "cleared"],
  // Removal deletes the member's runners; their runs, queued commands,
  // events and folder restores cascade, and an open runner socket closes on
  // its next heartbeat.
  [desktopRunners.userId, "cleared"],
  [desktopRunnerRuns.userId, "cleared"],
  [desktopRunnerFolderRestores.userId, "cleared"],
  [searchHistoryEntries.userId, "cleared"],
  [searchHistoryCountryClears.userId, "cleared"],
  [searchHistoryOwners.userId, "cleared"],
  [clipboardPinEnvelopes.userId, "cleared"],
  [dictationLearnedFixes.userId, "cleared"],
  [searchHistoryTombstones.userId, "cleared"],
  [workspaceMembers.userId, "cleared"],
  [taskAssignees.userId, "reassigned"],
  [workObligations.ownerUserId, "reassigned"],
  [timeEntries.approverUserId, "cleared"],
  [contacts.originatingAttorneyId, "cleared"],
  [contacts.responsibleAttorneyId, "cleared"],
  [workspaces.leadUserId, "cleared"],
  [flowRuns.triggerSource, "cleared"],
  [desktopEditSessions.createdBy, "cleared"],
  [desktopEditSessions.takeoverRequestedBy, "cleared"],
  [desktopEditHandoffs.createdBy, "cleared"],
  [pdfSigningSessions.createdBy, "cleared"],
  [chatToolGrants.userId, "cleared"],
  [chatAgentPermissions.userId, "cleared"],
  [chatLimitReminders.userId, "cleared"],
  [chatBrowserSiteGrants.userId, "cleared"],
  [chatBrowserSiteNotes.userId, "cleared"],
  [chatThreadShares.userId, "cleared"],
  [chatThreadReaderStates.userId, "cleared"],
  [invitation.inviterId, "cleared"],
  [correspondence.assigneeId, "cleared"],
  // Revoked by `removeOrganizationMemberWithAuthArtifacts`.
  [session.userId, "cleared"],
  [mcpUserConnections.userId, "cleared"],
  [mcpOAuthState.userId, "cleared"],
  [sharepointConnections.userId, "cleared"],
  [sharepointOAuthState.userId, "cleared"],
  [apikey.referenceId, "cleared"],
  [oauthAccessToken.userId, "cleared"],
  [oauthRefreshToken.userId, "cleared"],
  [oauthConsent.userId, "cleared"],
  [mcpWebHandoff.userId, "cleared"],
  [agentRegistration.boundUserId, "cleared"],
  [agentDelegation.userId, "cleared"],
  [folioCollabRoomTokens.userId, "cleared"],
];

/**
 * Every column matter removal (`handlers/workspaces/members/remove.ts` with
 * `clearMemberAssignments`) changes for the departing member. The schema coverage guard derives from this list.
 */
export const WORKSPACE_MEMBER_CLEANUP_COLUMNS: readonly (readonly [
  PgColumn,
  MemberCleanupDisposition,
])[] = [
  [workspaceMembers.userId, "cleared"],
  [taskAssignees.userId, "reassigned"],
  [workObligations.ownerUserId, "reassigned"],
  [timeEntries.approverUserId, "cleared"],
  [workspaces.leadUserId, "cleared"],
  [correspondence.assigneeId, "cleared"],
  [desktopEditSessions.createdBy, "cleared"],
  [desktopEditSessions.takeoverRequestedBy, "cleared"],
  [desktopEditHandoffs.createdBy, "cleared"],
  [pdfSigningSessions.createdBy, "cleared"],
];
