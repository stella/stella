import type { SafeId } from "@/api/lib/branded-types";
import { TASK_STATUS } from "@/api/lib/entity-constants";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { ASSIGNEE_WITHOUT_ACCESS_MESSAGE } from "@/api/lib/tasks/assignment-membership";

export const ACTIVE_TASK_REASSIGNMENT_STATUSES = [
  TASK_STATUS.OPEN,
  TASK_STATUS.IN_PROGRESS,
  TASK_STATUS.IN_REVIEW,
] as const;

export type AccountDeletionTaskAssignment = {
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
};

export type AccountDeletionTaskReassignment = {
  entityId: SafeId<"entity">;
  reassignedUserId: string;
};

export type AccountDeletionTaskReassignmentTarget =
  AccountDeletionTaskAssignment & {
    reassignedUserId: string;
  };

export type AccountDeletionTaskAssignmentMembershipPartition = {
  currentMembershipAssignments: AccountDeletionTaskAssignment[];
  staleAssignments: AccountDeletionTaskAssignment[];
};

export const isAccountDeletionActiveTaskStatus = (
  status: string | null,
): boolean =>
  status === null ||
  ACTIVE_TASK_REASSIGNMENT_STATUSES.some(
    (activeStatus) => activeStatus === status,
  );

export const buildAccountDeletionTaskReassignmentTargets = ({
  currentUserId,
  currentTaskAssignments,
  reassignments,
}: {
  currentUserId: string;
  currentTaskAssignments: readonly AccountDeletionTaskAssignment[];
  reassignments: readonly AccountDeletionTaskReassignment[];
}): AccountDeletionTaskReassignmentTarget[] => {
  const targetByEntityId = new Map(
    reassignments.map((item) => [item.entityId, item.reassignedUserId]),
  );
  const targets: AccountDeletionTaskReassignmentTarget[] = [];

  for (const assignment of currentTaskAssignments) {
    const reassignedUserId = targetByEntityId.get(assignment.entityId);
    if (!reassignedUserId) {
      continue;
    }

    if (reassignedUserId === currentUserId) {
      throw new HandlerError({
        code: "account_deletion_task_reassignment_invalid",
        status: 400,
        message: "Task reassignment target must be another person.",
      });
    }

    targets.push({
      entityId: assignment.entityId,
      reassignedUserId,
      workspaceId: assignment.workspaceId,
    });
  }

  return targets;
};

export const partitionAccountDeletionTaskAssignmentsByMembership = ({
  currentWorkspaceIds,
  taskAssignments,
}: {
  currentWorkspaceIds: ReadonlySet<string>;
  taskAssignments: readonly AccountDeletionTaskAssignment[];
}): AccountDeletionTaskAssignmentMembershipPartition => {
  const currentMembershipAssignments: AccountDeletionTaskAssignment[] = [];
  const staleAssignments: AccountDeletionTaskAssignment[] = [];

  for (const assignment of taskAssignments) {
    if (currentWorkspaceIds.has(assignment.workspaceId)) {
      currentMembershipAssignments.push(assignment);
      continue;
    }

    staleAssignments.push(assignment);
  }

  return { currentMembershipAssignments, staleAssignments };
};

export const validateAccountDeletionTaskReassignmentTargets = ({
  existingReassignmentKeys,
  targets,
  recipientKeys,
}: {
  existingReassignmentKeys: ReadonlySet<string>;
  targets: readonly AccountDeletionTaskReassignmentTarget[];
  recipientKeys: ReadonlySet<string>;
}): AccountDeletionTaskReassignment[] => {
  const updates: AccountDeletionTaskReassignment[] = [];

  for (const target of targets) {
    const recipientKey = `${target.workspaceId}:${target.reassignedUserId}`;
    if (!recipientKeys.has(recipientKey)) {
      throw new HandlerError({
        code: "account_deletion_task_reassignment_invalid",
        status: 400,
        message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
      });
    }

    const assignmentKey = `${target.entityId}:${target.reassignedUserId}`;
    if (existingReassignmentKeys.has(assignmentKey)) {
      throw new HandlerError({
        code: "account_deletion_task_reassignment_invalid",
        status: 400,
        message:
          "Selected task reassignment target is already assigned to one of the tasks.",
      });
    }

    updates.push({
      entityId: target.entityId,
      reassignedUserId: target.reassignedUserId,
    });
  }

  return updates;
};
