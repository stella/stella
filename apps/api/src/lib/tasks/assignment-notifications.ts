import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

import { member as organizationMember, user } from "@/api/db/auth-schema";
import { workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import {
  defineOwedWork,
  type OwedWorkPayload,
  oweWork,
  startOwedWork,
} from "@/api/lib/idempotency/owed-work";
import { fanOutNotifications } from "@/api/lib/notifications/notifications";
import type { NewNotification } from "@/api/lib/notifications/notifications";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  standingTaskAssignees,
  type WrittenTaskAssignment,
} from "@/api/lib/tasks/assignment-membership";

/** The news one write owes the people it made assignees. */
export type OwedTaskAssigned = {
  organizationId: SafeId<"organization">;
  payload: OwedWorkPayload<"task_assigned">;
};

type OweTaskAssignedOptions = {
  actorUserId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  written: readonly WrittenTaskAssignment[];
};

/**
 * Records the "you were assigned a task" news of the assignments one write
 * changed, inside that write's transaction; null when it has none.
 *
 * Only the `assignee` role is announced, and never to the actor: assigning
 * yourself is not news. A repeat of the same assignment changes no row, so
 * `written` holds nothing; each move into the assignee role is its own write,
 * so assignee, then reviewer, then assignee again is announced twice.
 */
export const oweTaskAssigned = async (
  tx: Transaction,
  { actorUserId, workspaceId, written }: OweTaskAssignedOptions,
): Promise<OwedTaskAssigned | null> => {
  const assignmentIds = written
    .filter(
      (assignment) =>
        assignment.role === TASK_ASSIGNEE_ROLE.ASSIGNEE &&
        assignment.userId !== actorUserId,
    )
    .map(({ id }) => id);
  if (assignmentIds.length === 0) {
    return null;
  }
  // The organization comes from the matter row, not the request. The actor
  // just wrote to this matter, so a miss is a broken invariant.
  const [matter] = await tx
    .select({ organizationId: workspaces.organizationId })
    .from(workspaces)
    .innerJoin(
      organizationMember,
      and(
        eq(organizationMember.organizationId, workspaces.organizationId),
        eq(organizationMember.userId, actorUserId),
      ),
    )
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  const organizationId =
    matter?.organizationId ??
    panic("the assigning user's membership row is missing");
  const writeId = Bun.randomUUIDv7();
  const payload = { writeId, actorUserId, workspaceId, assignmentIds };
  await oweWork(tx, {
    kind: "task_assigned",
    sourceId: writeId,
    organizationId,
    payload,
  });
  return { organizationId, payload };
};

/**
 * The notifications the news still calls for: an assignment taken back since,
 * or a person who left the matter, needs none.
 */
export const taskAssignedNotifications = async (
  db: Pick<Transaction, "select">,
  owed: OwedTaskAssigned,
): Promise<NewNotification[]> => {
  const { actorUserId, assignmentIds, workspaceId, writeId } = owed.payload;
  const assignments = await standingTaskAssignees(db, {
    organizationId: owed.organizationId,
    workspaceId,
    assignmentIds,
  });
  if (assignments.length === 0) {
    return [];
  }
  const [actor] = await db
    .select({ name: user.name })
    .from(user)
    .innerJoin(
      organizationMember,
      and(
        eq(organizationMember.userId, user.id),
        eq(organizationMember.organizationId, owed.organizationId),
      ),
    )
    .where(eq(user.id, actorUserId))
    .limit(1);
  if (actor === undefined) {
    // The news names who assigned, so one who left announces nothing.
    return [];
  }
  return assignments.map((assignment): NewNotification => ({
    kind: NOTIFICATION_KIND.TASK_ASSIGNED,
    metadata: { actorName: actor.name },
    entityType: "task",
    entityId: assignment.entityId,
    workspaceId,
    organizationId: owed.organizationId,
    userId: brandPersistedUserId(assignment.userId),
    idempotencyKey: `task_assigned:${assignment.entityId}:${assignment.userId}:${assignment.id}:${writeId}`,
  }));
};

/** Tells the people a write made assignees, once each. */
export const taskAssignedWork = defineOwedWork(
  "task_assigned",
  async (owed, db) => {
    await fanOutNotifications(await taskAssignedNotifications(db, owed), db);
    return Result.ok();
  },
);

/** Starts the recorded news once its assignments have committed. */
export const startTaskAssigned = (owed: OwedTaskAssigned | null): void => {
  if (owed !== null) {
    startOwedWork(taskAssignedWork, { sourceId: owed.payload.writeId });
  }
};
