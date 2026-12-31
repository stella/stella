import { Result } from "better-result";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { lifecycleIs } from "@/api/db/literal-comparison";
import type { Transaction } from "@/api/db/root";
import { resultTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import {
  correspondence,
  desktopEditSessions,
  timeEntries,
  WORK_OBLIGATION_EVENT_TYPE,
  WORK_OBLIGATION_STATUS,
  workObligationEvents,
  workObligations,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { organizationWorkspaceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockChatOwnerStoredContentTransitionOnTx } from "@/api/lib/chat/thread-stored-content-egress";
import {
  authProviderIdSchema,
  userIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { lockWorkspaceLifecycle } from "@/api/lib/db/aggregate-lock";
import { closeSessionConnections } from "@/api/lib/desktop-edit-session-notifications";
import { endRunsWithoutAccessSoon } from "@/api/lib/desktop-runner/access-ended";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  clearMemberAssignments,
  memberEditClosure,
} from "@/api/lib/member-assignment-offboarding";
import { broadcastWorkspaceResourceSetUpdated } from "@/api/lib/resource-realtime";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { broadcastSessionEvent, revokeWorkspaceSseAccess } from "@/api/lib/sse";
import {
  ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
  lockAssignablePeople,
} from "@/api/lib/tasks/assignment-membership";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Remove one member from a matter, revoking their live access and " +
    "cancelling their open desktop editing sessions. Their active work " +
    "obligations are unassigned rather than deleted; refused when they are the " +
    "matter's last member, when a timer of theirs is still running, or when " +
    "they own more work obligations than one call may unassign at once.",
  permissions: { workspace: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  realtime: organizationWorkspaceRealtimeUpdates,
  mcp: { type: "tool", name: "remove_matter_member" },
  params: workspaceParams({ userId: authProviderIdSchema }),
  body: v.optional(v.object({ reassign_to: v.optional(userIdSchema) })),
} satisfies WorkspaceHandlerConfig;

export type RemoveWorkspaceMemberProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  actorUserId: SafeId<"user">;
  reassignTo?: SafeId<"user"> | undefined;
  recordAuditEvent: AuditRecorder;
  dependencies?: RemoveWorkspaceMemberDependencies | undefined;
};

export type RemoveWorkspaceMemberDependencies = {
  broadcastSessionEvent: typeof broadcastSessionEvent;
  broadcastWorkspaceResourceSetUpdated: typeof broadcastWorkspaceResourceSetUpdated;
  closeSessionConnections: typeof closeSessionConnections;
  endRunsWithoutAccessSoon: typeof endRunsWithoutAccessSoon;
  revokeWorkspaceSseAccess: typeof revokeWorkspaceSseAccess;
};

const defaultRemoveWorkspaceMemberDependencies = {
  broadcastSessionEvent,
  broadcastWorkspaceResourceSetUpdated,
  closeSessionConnections,
  endRunsWithoutAccessSoon,
  revokeWorkspaceSseAccess,
} satisfies RemoveWorkspaceMemberDependencies;

type MemberWorkScope = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
};

const lockActiveMemberTimer = async ({
  tx,
  workspaceId,
  userId,
}: MemberWorkScope) => {
  const activeTimers = await tx
    .select({ id: timeEntries.id })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.userId, userId),
        isNotNull(timeEntries.timerStartedAt),
        isNull(timeEntries.timerStoppedAt),
      ),
    )
    .limit(1)
    .for("update");

  return activeTimers.at(0);
};

const readMemberWorkToUnassign = ({
  tx,
  workspaceId,
  userId,
}: MemberWorkScope) =>
  tx
    .select({
      entityId: workObligations.entityId,
      status: workObligations.status,
    })
    .from(workObligations)
    .where(
      and(
        eq(workObligations.workspaceId, workspaceId),
        eq(workObligations.ownerUserId, userId),
        inArray(workObligations.status, [
          WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
          WORK_OBLIGATION_STATUS.ACTIVE,
        ]),
      ),
    )
    .limit(LIMITS.workspaceMemberRemovalWorkObligationsMax + 1)
    .for("update");

type RemovedMemberAuditEventsOptions = {
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  deletedId: SafeId<"workspaceMember">;
  closedSessionCount: number;
  leadWasCleared: boolean;
  ownedWork: Awaited<ReturnType<typeof readMemberWorkToUnassign>>;
  nextOwnerUserId: SafeId<"user"> | null;
  nextWorkStatus:
    | typeof WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT
    | typeof WORK_OBLIGATION_STATUS.UNASSIGNED;
};

const removedMemberAuditEvents = ({
  workspaceId,
  userId,
  deletedId,
  closedSessionCount,
  leadWasCleared,
  ownedWork,
  nextOwnerUserId,
  nextWorkStatus,
}: RemovedMemberAuditEventsOptions) => {
  const auditEvents: AuditEvent[] = [
    {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE_MEMBER,
      resourceId: deletedId,
      changes: {
        deleted: {
          old: { userId, workspaceId },
          new: null,
        },
      },
      metadata: {
        closedDesktopEditSessions: closedSessionCount,
        unassignedWorkObligations: ownedWork.length,
        correspondenceAssignmentDisposition: "cleared",
      },
    },
  ];

  for (const work of ownedWork) {
    auditEvents.push({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
      resourceId: work.entityId,
      changes: {
        ownerUserId: { old: userId, new: nextOwnerUserId },
        status: {
          old: work.status,
          new: nextWorkStatus,
        },
      },
      metadata: { cause: "owner_removed_from_workspace" },
    });
  }

  if (leadWasCleared) {
    auditEvents.push({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
      resourceId: workspaceId,
      changes: {
        leadUserId: {
          old: userId,
          new: null,
        },
      },
    });
  }
  return auditEvents;
};

type RemovedMemberWorkEventsOptions = {
  ownedWork: Awaited<ReturnType<typeof readMemberWorkToUnassign>>;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  actorUserId: SafeId<"user">;
  nextOwnerUserId: SafeId<"user"> | null;
  now: Date;
};

const removedMemberWorkEvents = ({
  ownedWork,
  workspaceId,
  userId,
  actorUserId,
  nextOwnerUserId,
  now,
}: RemovedMemberWorkEventsOptions) =>
  ownedWork.map(
    ({ entityId }) =>
      ({
        id: createSafeId<"workObligationEvent">(),
        workspaceId,
        obligationEntityId: entityId,
        actorUserId,
        type: WORK_OBLIGATION_EVENT_TYPE.DELEGATED,
        details: {
          type: "ownership_changed",
          previousOwnerUserId: userId,
          nextOwnerUserId,
          cause: "owner_removed_from_workspace",
        },
        occurredAt: now,
      }) as const satisfies typeof workObligationEvents.$inferInsert,
  );

// Shared remove-member logic reused by the HTTP handler and the
// `remove_matter_member` MCP tool. Keeps the tx (last-member guard, lead
// clear, desktop-edit session cancel, audit events) and the in-process SSE
// dispatch together so member removal has identical side effects on both
// transports.
export const removeWorkspaceMemberHandler = async function* ({
  safeDb,
  workspaceId,
  userId,
  actorUserId,
  reassignTo,
  recordAuditEvent,
  dependencies = defaultRemoveWorkspaceMemberDependencies,
}: RemoveWorkspaceMemberProps) {
  // One answer for a missing workspace, member or row: a non-member
  // learns nothing about which.
  const memberNotFound = Result.err(
    new HandlerError({ status: 404, message: "Member not found" }),
  );
  const nextOwnerUserId = reassignTo ?? null;
  const nextWorkStatus = reassignTo
    ? WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT
    : WORK_OBLIGATION_STATUS.UNASSIGNED;
  // Lock + delete in one transaction to prevent TOCTOU.
  // FOR UPDATE on the row select (not aggregate) locks
  // member rows so concurrent removals serialize.
  const txResult = yield* Result.await(
    resultTx(safeDb, async (tx) => {
      const authorityRows = await tx
        .select({ organizationId: workspaces.organizationId })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .limit(1);
      const authority = authorityRows.at(0);
      if (!authority) {
        return memberNotFound;
      }
      await lockChatOwnerStoredContentTransitionOnTx(tx, {
        organizationId: authority.organizationId,
        userId,
      });

      // Timer starts take this lock before inserting. Hold it through the
      // active-timer check and member deletion so removal cannot strand a
      // timer that starts concurrently.
      await lockWorkspaceLifecycle(tx, workspaceId);

      const workspaceRows = await tx
        .select({ leadUserId: workspaces.leadUserId })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for("update");
      const workspace = workspaceRows.at(0);

      if (!workspace) {
        return memberNotFound;
      }

      // Before the matter's own memberships, as every assignment write does.
      const canTakeOver =
        reassignTo === undefined ||
        (reassignTo !== userId &&
          (
            await lockAssignablePeople({
              tx,
              workspaceId,
              userIds: [reassignTo],
            })
          ).has(reassignTo));

      const lockedRows = await tx
        .select({
          id: workspaceMembers.id,
          userId: workspaceMembers.userId,
        })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.workspaceId, workspaceId))
        .for("update");

      // Check membership before the count guard so a non-member
      // gets 404, not 400 "last member".
      if (!lockedRows.some((r) => r.userId === userId)) {
        return memberNotFound;
      }

      if (lockedRows.length <= 1) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Cannot remove the last workspace member",
          }),
        );
      }

      if (!canTakeOver) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
          }),
        );
      }

      if (await lockActiveMemberTimer({ tx, workspaceId, userId })) {
        return Result.err(
          new HandlerError({
            status: 409,
            message: "Stop the member's active timer before removing them",
          }),
        );
      }

      const ownedWork = await readMemberWorkToUnassign({
        tx,
        workspaceId,
        userId,
      });

      if (ownedWork.length > LIMITS.workspaceMemberRemovalWorkObligationsMax) {
        return Result.err(
          new HandlerError({
            status: 409,
            message: `Cannot remove a member with more than ${LIMITS.workspaceMemberRemovalWorkObligationsMax} owned work obligations. Reassign their work first.`,
          }),
        );
      }

      await clearMemberAssignments({
        tx,
        scope: { type: "workspace", workspaceId },
        userId,
        actor: { type: "user", userId: actorUserId },
        reassignTo,
        recordAuditEvent,
      });

      const unassignedCorrespondence = await tx
        .update(correspondence)
        .set({ assigneeId: null, updatedAt: new Date() })
        .where(
          and(
            eq(correspondence.workspaceId, workspaceId),
            eq(correspondence.assigneeId, userId),
          ),
        )
        .returning({ id: correspondence.id });

      if (ownedWork.length > 0) {
        const activeEntityIds = ownedWork.map(({ entityId }) => entityId);
        const now = new Date();

        await tx
          .update(workObligations)
          .set({
            ownerUserId: nextOwnerUserId,
            status: nextWorkStatus,
            acknowledgedAt: null,
            acknowledgedByUserId: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(workObligations.workspaceId, workspaceId),
              eq(workObligations.ownerUserId, userId),
              inArray(workObligations.entityId, activeEntityIds),
              inArray(workObligations.status, [
                WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
                WORK_OBLIGATION_STATUS.ACTIVE,
              ]),
            ),
          );

        await tx.insert(workObligationEvents).values(
          removedMemberWorkEvents({
            ownedWork,
            workspaceId,
            userId,
            actorUserId,
            nextOwnerUserId,
            now,
          }),
        );
      }

      const leadWasCleared = workspace.leadUserId === userId;
      if (leadWasCleared) {
        await tx
          .update(workspaces)
          .set({ leadUserId: null })
          .where(eq(workspaces.id, workspaceId));
      }

      const closure = memberEditClosure({
        tx,
        organizationId: authority.organizationId,
        userId,
        actor: { type: "user", userId: actorUserId },
        closedAt: new Date(),
      });
      const closedSessions = await tx
        .update(desktopEditSessions)
        .set({
          status: closure.status,
          closedAt: closure.closedAt,
          closeReason: closure.closeReason,
        })
        .where(
          and(
            eq(desktopEditSessions.workspaceId, workspaceId),
            eq(desktopEditSessions.createdBy, userId),
            lifecycleIs(desktopEditSessions.status, "open"),
          ),
        )
        .returning(closure.columns);
      await closure.scheduleCleanup(closedSessions);

      // Last of the matter's rows: a person who leaves by themselves may see
      // the matter only through this one.
      const deleteResult = await tx
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.userId, userId),
          ),
        )
        .returning({ id: workspaceMembers.id });
      const deleted = deleteResult.at(0);

      if (!deleted) {
        return memberNotFound;
      }

      await recordAuditEvent(
        tx,
        removedMemberAuditEvents({
          workspaceId,
          userId,
          deletedId: deleted.id,
          closedSessionCount: closedSessions.length,
          leadWasCleared,
          ownedWork,
          nextOwnerUserId,
          nextWorkStatus,
        }),
      );

      return Result.ok({
        id: deleted.id,
        organizationId: authority.organizationId,
        closedSessionIds: closedSessions.map((session) => session.id),
        unassignedCorrespondenceCount: unassignedCorrespondence.length,
      });
    }),
  );

  dependencies.endRunsWithoutAccessSoon({
    organizationId: txResult.organizationId,
    userId,
  });
  await dependencies.revokeWorkspaceSseAccess(workspaceId, userId);

  for (const sessionId of txResult.closedSessionIds) {
    dependencies.broadcastSessionEvent(sessionId, {
      type: "session-closed",
      data: { reason: "released" },
    });
    dependencies.closeSessionConnections(sessionId);
  }

  if (txResult.closedSessionIds.length > 0) {
    dependencies.broadcastWorkspaceResourceSetUpdated(
      workspaceId,
      RESOURCE_TYPE.ENTITY,
    );
  }

  if (txResult.unassignedCorrespondenceCount > 0) {
    dependencies.broadcastWorkspaceResourceSetUpdated(
      workspaceId,
      RESOURCE_TYPE.CORRESPONDENCE,
    );
  }

  return Result.ok({ id: txResult.id });
};

export const createRemoveWorkspaceMember = (
  dependencies: RemoveWorkspaceMemberDependencies = defaultRemoveWorkspaceMemberDependencies,
) =>
  createSafeHandler(
    config,
    async function* ({
      safeDb,
      workspaceId,
      params: { userId },
      body,
      user,
      recordAuditEvent,
    }) {
      return yield* removeWorkspaceMemberHandler({
        safeDb,
        workspaceId,
        userId: brandPersistedUserId(userId),
        actorUserId: user.id,
        reassignTo:
          body?.reassign_to !== undefined
            ? brandPersistedUserId(body.reassign_to)
            : undefined,
        recordAuditEvent,
        dependencies,
      });
    },
  );

const removeWorkspaceMember = createRemoveWorkspaceMember();

export default removeWorkspaceMember;
