import { panic } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import { abortTransaction } from "@/api/db/safe-db";
import { taskAssignees, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { holdOrganizationMembers } from "@/api/lib/db/aggregate-lock";
import {
  TASK_ASSIGNEE_ROLE,
  type TaskAssigneeRole,
} from "@/api/lib/entity-constants";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/** Refusal of an assignee or owner who could not open the task. */
export const ASSIGNEE_WITHOUT_ACCESS_MESSAGE =
  "User cannot open this matter. Choose someone who can, or add them to the matter first.";

/**
 * Assignment writes lock workspace KEY SHARE, then organization membership and
 * entity. They leave matter memberships alone: every removal of one holds its
 * workspace UPDATE, so none ends while the write holds the workspace.
 * Removal holds workspace UPDATE, then membership, run, step, obligation and assignment.
 * Workflow writes use workspace KEY SHARE -> run -> step -> obligation ->
 * entity; removal uses the same prefix before cancelling runs and clearing grants.
 * Organization removal locks workspace UPDATE -> organization membership -> matter membership.
 * Account erasure retains organization membership first, then tries workspace
 * advisory/UPDATE without waiting (retryable 409 on contention), then
 * matter memberships before obligations and assignments.
 */
class HeldAssignablePeople extends Set<string> {
  readonly #tx: Transaction;
  readonly workspaceId: SafeId<"workspace">;

  constructor(
    {
      tx,
      workspaceId,
    }: Pick<LockAssignablePeopleOptions, "tx" | "workspaceId">,
    userIds: readonly string[],
  ) {
    super(userIds);
    this.#tx = tx;
    this.workspaceId = workspaceId;
  }

  /** The hold ends with its transaction, and so does what it proves. */
  isHeldIn(tx: Transaction) {
    return this.#tx === tx;
  }
}

/**
 * Who a task in this matter can go to, checked and held by
 * `lockAssignablePeople` until the transaction ends. An assignment write asks
 * for it, so none can skip the check or repeat it.
 */
export type AssignablePeople = HeldAssignablePeople;

type LockAssignablePeopleOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  userIds: readonly string[];
};

/**
 * Those of `userIds` a task in this matter can go to: everyone who can open
 * the matter now, by the database's own access rule, whether they are
 * assigned to it or reach it through their role.
 */
export const lockAssignablePeople = async ({
  tx,
  workspaceId,
  userIds,
}: LockAssignablePeopleOptions): Promise<AssignablePeople> => {
  const workspacesLocked = await tx
    .select({ organizationId: workspaces.organizationId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .for("key share");
  const workspace = workspacesLocked.at(0);
  if (!workspace) {
    return new HeldAssignablePeople({ tx, workspaceId }, []);
  }
  const uniqueIds = [...new Set(userIds)].toSorted();
  if (uniqueIds.length === 0) {
    return new HeldAssignablePeople({ tx, workspaceId }, []);
  }
  // Removal from the organization locks only the matters it finds the person
  // in. One they reach by role alone is not among them until this write
  // commits, so the write holds their membership: removal then either sees the
  // new assignment or has already ended the membership.
  await holdOrganizationMembers({
    tx,
    organizationIds: [workspace.organizationId],
    userIds: uniqueIds,
  });
  const people = await tx
    .select({ userId: member.userId })
    .from(member)
    .where(
      and(
        eq(member.organizationId, workspace.organizationId),
        inArray(member.userId, uniqueIds),
        memberReachesMatterSql(
          { organizationId: member.organizationId, userId: member.userId },
          workspaceId,
        ),
      ),
    )
    .limit(uniqueIds.length);
  return new HeldAssignablePeople(
    { tx, workspaceId },
    people.map((row) => row.userId),
  );
};

type SelectTaskRecipientsOptions = {
  workspaceIds: readonly SafeId<"workspace">[];
  /** Further conditions on `member` and `workspaces`. */
  where: SQL | undefined;
  limit: number;
};

/** Who can open each of these matters, one row per person and matter. */
export const selectTaskRecipients = async (
  db: Pick<Transaction, "select">,
  { workspaceIds, where, limit }: SelectTaskRecipientsOptions,
) =>
  await db
    .select({
      workspaceId: workspaces.id,
      userId: user.id,
      userName: user.name,
    })
    .from(workspaces)
    .innerJoin(member, eq(member.organizationId, workspaces.organizationId))
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(
        inArray(workspaces.id, [...workspaceIds]),
        where,
        memberReachesMatterSql(
          { organizationId: member.organizationId, userId: member.userId },
          workspaces.id,
        ),
      ),
    )
    .limit(limit);

type WriteTaskAssignmentsOptions = {
  tx: Transaction;
  /** From `lockAssignablePeople` in this same transaction. */
  assignable: AssignablePeople;
  assignments: readonly {
    entityId: SafeId<"entity">;
    userId: string;
    role: TaskAssigneeRole;
  }[];
};

/**
 * One assignment row this write actually changed: inserted, or moved to a
 * different role. `id` is the row's identity, which a repeat of the same
 * assignment keeps and a remove-then-add replaces, so it names the assignment
 * event rather than the moment it was written.
 */
export type WrittenTaskAssignment = {
  id: SafeId<"taskAssignee">;
  entityId: SafeId<"entity">;
  userId: string;
  role: TaskAssigneeRole;
};

export const writeTaskAssignments = async ({
  tx,
  assignable,
  assignments,
}: WriteTaskAssignmentsOptions): Promise<WrittenTaskAssignment[]> => {
  // audit: skip - createTaskEntityHandler, addAssigneeHandler and moveAssigneeHandler record task events in the same transaction.
  if (assignments.length === 0) {
    return [];
  }
  if (!assignable.isHeldIn(tx)) {
    return panic("Assignable people were checked in another transaction");
  }
  if (assignments.some((row) => !assignable.has(row.userId))) {
    abortTransaction(
      new HandlerError({
        status: 400,
        message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
      }),
    );
  }
  // A repeat of an existing assignment leaves the row untouched and returns
  // nothing, so callers see only the assignments this write changed.
  return await tx
    .insert(taskAssignees)
    .values(
      assignments.map((assignment) => ({
        ...assignment,
        workspaceId: assignable.workspaceId,
      })),
    )
    .onConflictDoUpdate({
      target: [taskAssignees.entityId, taskAssignees.userId],
      set: { role: sql`excluded.role` },
      setWhere: sql`${taskAssignees.role} IS DISTINCT FROM excluded.role`,
    })
    .returning({
      id: taskAssignees.id,
      entityId: taskAssignees.entityId,
      userId: taskAssignees.userId,
      role: taskAssignees.role,
    });
};

type RemoveTaskAssignmentOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  userId: string;
};

export const removeTaskAssignment = async ({
  tx,
  workspaceId,
  entityId,
  userId,
}: RemoveTaskAssignmentOptions): Promise<boolean> => {
  // audit: skip - removeAssigneeHandler and moveAssigneeHandler record task events in the same transaction.
  const removed = await tx
    .delete(taskAssignees)
    .where(
      and(
        eq(taskAssignees.workspaceId, workspaceId),
        eq(taskAssignees.entityId, entityId),
        eq(taskAssignees.userId, userId),
      ),
    )
    .returning({ id: taskAssignees.id });
  return removed.length > 0;
};

type StandingTaskAssigneesOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  assignmentIds: readonly SafeId<"taskAssignee">[];
};

/**
 * Those of the assignments that still make their person the task's assignee,
 * while that person can open the matter.
 */
export const standingTaskAssignees = async (
  db: Pick<Transaction, "select">,
  { organizationId, workspaceId, assignmentIds }: StandingTaskAssigneesOptions,
) =>
  await db
    .select({
      id: taskAssignees.id,
      entityId: taskAssignees.entityId,
      userId: taskAssignees.userId,
    })
    .from(taskAssignees)
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, taskAssignees.workspaceId),
        eq(workspaces.organizationId, organizationId),
      ),
    )
    .innerJoin(
      member,
      and(
        eq(member.organizationId, workspaces.organizationId),
        eq(member.userId, taskAssignees.userId),
      ),
    )
    .where(
      and(
        inArray(taskAssignees.id, [...assignmentIds]),
        eq(taskAssignees.workspaceId, workspaceId),
        eq(taskAssignees.role, TASK_ASSIGNEE_ROLE.ASSIGNEE),
        memberReachesMatterSql(
          { organizationId: member.organizationId, userId: member.userId },
          taskAssignees.workspaceId,
        ),
      ),
    )
    .limit(assignmentIds.length);
