import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";
import { SIGNAL_STATUS } from "@stll/api-contract/signals";

import { member } from "@/api/db/auth-schema";
import { inboxItemMarks, SIGNAL_EVENT_TYPE } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { transitionSignal } from "@/api/handlers/signals/transition";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockWorkspacesForEntityCap } from "@/api/lib/entity-cap-lock";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  hasMemberPermission,
  rolesGranting,
} from "@/api/lib/permission-authorization";
import type { InboxReader } from "@/api/lib/signals/inbox/items";
import {
  inboxItemNotFound,
  readersMark,
  waitingItem,
} from "@/api/lib/signals/inbox/marks";
import type { InboxItemRef } from "@/api/lib/signals/inbox/marks";
import { withVisibleSignal } from "@/api/lib/signals/proofs/signal-visible-to";
import {
  lockAssignablePeople,
  removeTaskAssignment,
  writeTaskAssignments,
} from "@/api/lib/tasks/assignment-membership";
import { oweTaskAssigned } from "@/api/lib/tasks/assignment-notifications";
import type { OwedTaskAssigned } from "@/api/lib/tasks/assignment-notifications";
import { lockOrgUserIdsForAssignment } from "@/api/lib/validated-org-user-id";
import { handOverWorkObligation } from "@/api/lib/work-obligations/hand-over";
import { lockWorkObligation } from "@/api/lib/work-obligations/lock-work-obligation";
import { isClosedWorkObligationStatus } from "@/api/lib/work-obligations/transitions";

type PassOnOptions<Item extends InboxItemRef = InboxItemRef> = {
  tx: Transaction;
  reader: InboxReader;
  item: Item;
  toUserId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

type PassedOn = { toUserId: SafeId<"user">; owed: OwedTaskAssigned | null };

const cannotOpen = () =>
  new HandlerError({
    status: 400,
    code: "inbox_person_without_access",
    message: "Choose someone who can open this item",
  });

const notPermitted = () =>
  new HandlerError({
    status: 403,
    message: "Passing this item on is not permitted",
  });

/** The item is with the colleague; what the reader had put off is over. */
const markPassedOn = async (
  { tx, reader, item, toUserId }: PassOnOptions,
  workspaceId: SafeId<"workspace"> | null,
) => {
  const isTask = item.type === INBOX_ITEM_TYPE.TASK;
  const passedOn = {
    laterUntil: null,
    seenAt: null,
    passedOnAt: reader.now,
    passedOnTo: toUserId,
  };
  // audit: skip - passInboxItemOn records the hand-over in this transaction.
  await tx
    .insert(inboxItemMarks)
    .values({
      id: createSafeId<"inboxItemMark">(),
      organizationId: reader.organizationId,
      workspaceId,
      userId: reader.userId,
      entityId: isTask ? item.taskId : null,
      signalId: isTask ? null : item.signalId,
      ...passedOn,
    })
    .onConflictDoUpdate({
      target: [
        inboxItemMarks.userId,
        isTask ? inboxItemMarks.entityId : inboxItemMarks.signalId,
      ],
      set: { ...passedOn, updatedAt: reader.now },
    });
};

/**
 * Whether the person who answers for the work keeps it: someone other than
 * the reader who can still open the matter does. Only that person can finish
 * the task, so otherwise it goes over with the task.
 */
const ownerStays = async (
  tx: Transaction,
  {
    ownerUserId,
    reader,
    workspaceId,
  }: {
    ownerUserId: string | null;
    reader: InboxReader;
    workspaceId: SafeId<"workspace">;
  },
) => {
  if (ownerUserId === null || ownerUserId === reader.userId) {
    return false;
  }
  const reached = await lockAssignablePeople({
    tx,
    workspaceId,
    userIds: [ownerUserId],
  });
  return reached.has(ownerUserId);
};

const passTaskOn = async (
  options: PassOnOptions<Extract<InboxItemRef, { taskId: unknown }>>,
  workspaceId: SafeId<"workspace">,
) => {
  const { tx, reader, item, toUserId, recordAuditEvent } = options;
  if (!hasMemberPermission(reader.memberRole, { entity: ["update"] })) {
    return Result.err(notPermitted());
  }
  // The matter, its people, then the obligation: the order every other write
  // takes.
  await lockWorkspacesForEntityCap(tx, [workspaceId]);
  const assignable = await lockAssignablePeople({
    tx,
    workspaceId,
    userIds: [toUserId],
  });
  if (!assignable.has(toUserId)) {
    return Result.err(cannotOpen());
  }
  const obligation = await lockWorkObligation(tx, {
    entityId: item.taskId,
    workspaceId,
  });
  // Finished or passed on by someone else before the locks were held.
  if ((await waitingItem(tx, reader, item)) === null) {
    return Result.err(inboxItemNotFound());
  }
  if (
    obligation !== undefined &&
    obligation.ownerUserId !== toUserId &&
    !isClosedWorkObligationStatus(obligation.status) &&
    !(await ownerStays(tx, {
      ownerUserId: obligation.ownerUserId,
      reader,
      workspaceId,
    }))
  ) {
    await handOverWorkObligation({
      tx,
      existing: obligation,
      actorUserId: reader.userId,
      nextOwnerUserId: toUserId,
      now: reader.now,
      recordAuditEvent,
    });
  }
  await removeTaskAssignment({
    tx,
    workspaceId,
    entityId: item.taskId,
    userId: reader.userId,
  });
  const written = await writeTaskAssignments({
    tx,
    assignable,
    assignments: [
      {
        entityId: item.taskId,
        userId: toUserId,
        role: TASK_ASSIGNEE_ROLE.ASSIGNEE,
      },
    ],
  });
  await markPassedOn(options, workspaceId);
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
    resourceId: item.taskId,
    workspaceId,
    metadata: { kind: "task", change: "inbox-passed-on", toUserId },
  });
  return Result.ok({
    toUserId,
    owed: await oweTaskAssigned(tx, {
      actorUserId: reader.userId,
      workspaceId,
      written,
    }),
  });
};

/** Without a matter, a request is for those who may triage. */
const maySeeRequest = async (
  { tx, reader, toUserId }: PassOnOptions,
  workspaceId: SafeId<"workspace"> | null,
) => {
  if (workspaceId !== null) {
    const people = await lockAssignablePeople({
      tx,
      workspaceId,
      userIds: [toUserId],
    });
    return people.has(toUserId);
  }
  const held = await lockOrgUserIdsForAssignment({
    tx,
    userIds: [toUserId],
    organizationId: reader.organizationId,
  });
  if (held === null) {
    return false;
  }
  const [found] = await tx
    .select({ userId: member.userId })
    .from(member)
    .where(
      and(
        eq(member.organizationId, reader.organizationId),
        eq(member.userId, toUserId),
        inArray(member.role, rolesGranting({ signal: ["triage"] })),
      ),
    )
    .limit(1);
  return found !== undefined;
};

const passSignalOn = async (
  options: PassOnOptions<Extract<InboxItemRef, { signalId: unknown }>>,
  workspaceId: SafeId<"workspace"> | null,
) => {
  const { tx: transaction, reader, item, toUserId, recordAuditEvent } = options;
  if (!(await maySeeRequest(options, workspaceId))) {
    return Result.err(cannotOpen());
  }
  return await withVisibleSignal(
    {
      tx: transaction,
      organizationId: reader.organizationId,
      actorUserId: reader.userId,
      memberRole: reader.memberRole,
      signalId: item.signalId,
    },
    async ({ tx, signal, actor, proof, existing }) => {
      const moved = await transitionSignal({
        tx,
        visibility: proof,
        signalId: signal,
        actorUserId: actor,
        from: [SIGNAL_STATUS.NEW, SIGNAL_STATUS.SNOOZED],
        // Put off by one person, it would stay hidden from the next.
        set: {
          assigneeUserId: toUserId,
          status: SIGNAL_STATUS.NEW,
          snoozedUntil: null,
        },
        event: {
          type: SIGNAL_EVENT_TYPE.ASSIGNED,
          payload: { assigneeUserId: toUserId },
        },
        audit: {
          recordAuditEvent,
          workspaceId: existing.workspaceId,
          previousStatus: existing.status,
          metadata: {
            kind: existing.kind,
            scoutKey: existing.scoutKey,
            change: "inbox-passed-on",
            toUserId,
          },
        },
      });
      if (moved.isErr()) {
        return Result.err(moved.error);
      }
      await markPassedOn(options, existing.workspaceId);
      return Result.ok({ toUserId, owed: null });
    },
  );
};

/** Whether an earlier request already gave the item to the same person. */
const alreadyPassedOn = async ({
  tx,
  reader,
  item,
  toUserId,
}: PassOnOptions) => {
  const [mark] = await tx
    .select({ id: inboxItemMarks.id })
    .from(inboxItemMarks)
    .where(
      and(readersMark(reader, item), eq(inboxItemMarks.passedOnTo, toUserId)),
    )
    .limit(1);
  return mark !== undefined;
};

/**
 * Gives an item of the reader's Inbox to a colleague who can open it. It
 * leaves the reader's list for the colleague's and stays under what is with
 * others until it is finished; all of that, or nothing.
 */
export const passInboxItemOn = async (
  options: PassOnOptions,
): Promise<Result<PassedOn, HandlerError>> => {
  const { tx, reader, item, toUserId } = options;
  if (toUserId === reader.userId) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "inbox_pass_on_to_self",
        message: "Choose a colleague to pass this item on to",
      }),
    );
  }
  const waiting = await waitingItem(tx, reader, item);
  if (waiting === null) {
    return (await alreadyPassedOn(options))
      ? Result.ok({ toUserId, owed: null })
      : Result.err(inboxItemNotFound());
  }
  if (item.type === INBOX_ITEM_TYPE.SIGNAL) {
    return await passSignalOn({ ...options, item }, waiting.workspaceId);
  }
  if (waiting.workspaceId === null || !waiting.finishable) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "inbox_item_not_changeable",
        message: "This item can no longer be changed",
      }),
    );
  }
  return await passTaskOn({ ...options, item }, waiting.workspaceId);
};
