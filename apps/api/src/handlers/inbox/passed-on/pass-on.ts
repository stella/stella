import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";
import { SIGNAL_KIND, SIGNAL_STATUS } from "@stll/api-contract/signals";

import { member } from "@/api/db/auth-schema";
import {
  entities,
  inboxItemMarks,
  SIGNAL_EVENT_TYPE,
  signals,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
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
  markEvent,
  readersMark,
  waitingItem,
} from "@/api/lib/signals/inbox/marks";
import type { InboxItemRef } from "@/api/lib/signals/inbox/marks";
import { withVisibleSignal } from "@/api/lib/signals/proofs/signal-visible-to";
import { signalVisibilityCondition } from "@/api/lib/signals/read";
import { transitionSignal } from "@/api/lib/signals/transition";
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

const cannotFinish = () =>
  new HandlerError({
    status: 400,
    code: "inbox_person_cannot_finish",
    message: "Choose someone who may finish this item",
  });

const notPassable = () =>
  new HandlerError({
    status: 409,
    code: "inbox_item_not_passable",
    message: "This item cannot be passed on",
  });

const notPermitted = () =>
  new HandlerError({
    status: 403,
    message: "Passing this item on is not permitted",
  });

/** The item is with the colleague; what the reader had put off is over. */
const markPassedOn = async (
  { tx, reader, item, toUserId, recordAuditEvent }: PassOnOptions,
  workspaceId: SafeId<"workspace"> | null,
) => {
  const isTask = item.type === INBOX_ITEM_TYPE.TASK;
  const passedOn = {
    laterUntil: null,
    seenAt: null,
    passedOnAt: reader.now,
    passedOnTo: toUserId,
  };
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
  await recordAuditEvent(
    tx,
    markEvent(item, workspaceId, { change: "inbox-passed-on", toUserId }),
  );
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

/** Whether the colleague's role holds what the item asks of them. */
const roleAllows = async (
  { tx, reader, toUserId }: PassOnOptions,
  permissions: Parameters<typeof rolesGranting>[0],
) => {
  const [found] = await tx
    .select({ userId: member.userId })
    .from(member)
    .where(
      and(
        eq(member.organizationId, reader.organizationId),
        eq(member.userId, toUserId),
        inArray(member.role, rolesGranting(permissions)),
      ),
    )
    .limit(1);
  return found !== undefined;
};

/**
 * The answer when the item no longer waits for the reader: an earlier request
 * may have given it to the same person. Only while they can still open it.
 */
const repeatedOrNotFound = async ({
  tx,
  reader,
  item,
  toUserId,
}: PassOnOptions): Promise<Result<PassedOn, HandlerError>> => {
  const given = and(
    readersMark(reader, item),
    eq(inboxItemMarks.passedOnTo, toUserId),
  );
  const [mark] =
    item.type === INBOX_ITEM_TYPE.TASK
      ? await tx
          .select({ id: inboxItemMarks.id })
          .from(inboxItemMarks)
          .innerJoin(entities, eq(entities.id, inboxItemMarks.entityId))
          .where(given)
          .limit(1)
      : await tx
          .select({ id: inboxItemMarks.id })
          .from(inboxItemMarks)
          .innerJoin(signals, eq(signals.id, inboxItemMarks.signalId))
          .where(and(given, signalVisibilityCondition(reader.memberRole)))
          .limit(1);
  return mark === undefined
    ? Result.err(inboxItemNotFound())
    : Result.ok({ toUserId, owed: null });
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
  const obligation = await lockWorkObligation(tx, {
    entityId: item.taskId,
    workspaceId,
  });
  // Finished, passed on or archived before the locks were held.
  const waiting = await waitingItem(tx, reader, item);
  if (waiting === null) {
    return await repeatedOrNotFound(options);
  }
  if (!waiting.finishable) {
    return Result.err(notPassable());
  }
  if (!assignable.has(toUserId)) {
    return Result.err(cannotOpen());
  }
  // Whoever gets the task has to be able to confirm and finish it.
  if (!(await roleAllows(options, { entity: ["update"] }))) {
    return Result.err(cannotFinish());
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
  // The colleague's own row goes too: a new one is what tells them, also when
  // they were on the task before.
  for (const userId of [reader.userId, toUserId]) {
    await removeTaskAssignment({
      tx,
      workspaceId,
      entityId: item.taskId,
      userId,
    });
  }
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
const mayOpenRequest = async (
  options: PassOnOptions,
  workspaceId: SafeId<"workspace"> | null,
) => {
  const { tx, reader, toUserId } = options;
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
  return held !== null && (await roleAllows(options, { signal: ["triage"] }));
};

const passSignalOn = async (
  options: PassOnOptions<Extract<InboxItemRef, { signalId: unknown }>>,
) => {
  const { tx: transaction, reader, item, toUserId, recordAuditEvent } = options;
  return await withVisibleSignal(
    {
      tx: transaction,
      organizationId: reader.organizationId,
      actorUserId: reader.userId,
      memberRole: reader.memberRole,
      signalId: item.signalId,
    },
    async ({
      tx,
      signal,
      actor,
      proof,
      existing,
    }): Promise<Result<PassedOn, HandlerError>> => {
      // Asked again under the lock: a request beside this one may have won.
      if ((await waitingItem(transaction, reader, item)) === null) {
        return await repeatedOrNotFound(options);
      }
      if (existing.kind === SIGNAL_KIND.LAW_CHANGE) {
        // It is with everyone who manages the skill, and with nobody else.
        return Result.err(notPassable());
      }
      if (!(await mayOpenRequest(options, existing.workspaceId))) {
        return Result.err(cannotOpen());
      }
      if (!(await roleAllows(options, { signal: ["resolve"] }))) {
        return Result.err(cannotFinish());
      }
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
          metadata: { kind: existing.kind, scoutKey: existing.scoutKey },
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
    return await repeatedOrNotFound(options);
  }
  if (item.type === INBOX_ITEM_TYPE.SIGNAL) {
    return await passSignalOn({ ...options, item });
  }
  return waiting.workspaceId === null
    ? Result.err(notPassable())
    : await passTaskOn({ ...options, item }, waiting.workspaceId);
};
