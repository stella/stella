import { and, eq, sql } from "drizzle-orm";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
  NOTIFICATION_MUTE_STATE,
} from "@stll/api-contract/notifications";
import type {
  NotificationEntityType,
  NotificationKind,
  NotificationMuteState,
} from "@stll/api-contract/notifications";

import { notificationMutes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedEntityId } from "@/api/lib/safe-id-boundaries";

/*
 * The one owner of which items a person silenced. Every delivery decision
 * (the inbox, push, email) reads them through `withoutMuted`, and every
 * surface that shows a mute through `readMuteStates`.
 */

/** What a notification points at, and whom it is for. */
type AddressedPointer = {
  entityId: string | null;
  entityType: NotificationEntityType | null;
  userId: SafeId<"user">;
};

/** The task a pointer names; null when it names something that cannot be muted. */
const mutableTaskId = ({
  entityId,
  entityType,
}: Omit<AddressedPointer, "userId">): SafeId<"entity"> | null =>
  entityType === NOTIFICATION_ENTITY_TYPE.TASK && entityId !== null
    ? brandPersistedEntityId(entityId)
    : null;

const muteKey = (userId: SafeId<"user">, taskId: SafeId<"entity">) =>
  `${userId}:${taskId}`;

/** Which of these people silenced which of these tasks, as far as `tx` may see. */
const readMuteKeys = async (
  tx: Pick<Transaction, "select">,
  pointers: readonly AddressedPointer[],
): Promise<ReadonlySet<string>> => {
  const pairs = new Map(
    pointers.flatMap((pointer) => {
      const taskId = mutableTaskId(pointer);
      return taskId === null
        ? []
        : [
            [
              muteKey(pointer.userId, taskId),
              { taskId, userId: pointer.userId },
            ] as const,
          ];
    }),
  );
  if (pairs.size === 0) {
    return new Set();
  }
  const wanted = [...pairs.values()];
  const rows = await tx
    .select({
      taskId: notificationMutes.taskId,
      userId: notificationMutes.userId,
    })
    .from(notificationMutes)
    .where(
      sql`(${notificationMutes.taskId}, ${notificationMutes.userId}) in (${sql.join(
        wanted.map((pair) => sql`(${pair.taskId}::uuid, ${pair.userId})`),
        sql`, `,
      )})`,
    )
    .limit(wanted.length);
  return new Set(rows.map((row) => muteKey(row.userId, row.taskId)));
};

/**
 * What of `rows` reaches its recipient: all but the news of an item they
 * silenced. A mention of them always does. A mute is visible to its person and
 * to the owner connection alone, so `tx` is one of the two.
 */
export const withoutMuted = async <
  T extends AddressedPointer & { kind: NotificationKind },
>(
  tx: Pick<Transaction, "select">,
  rows: readonly T[],
): Promise<T[]> => {
  const muted = await readMuteKeys(
    tx,
    rows.filter(({ kind }) => kind !== NOTIFICATION_KIND.MENTION),
  );
  return rows.filter((row) => {
    if (row.kind === NOTIFICATION_KIND.MENTION) {
      return true;
    }
    const taskId = mutableTaskId(row);
    return taskId === null || !muted.has(muteKey(row.userId, taskId));
  });
};

/**
 * Whether each of `pointers` leads to something its person silenced, in the
 * same order; null for what cannot be muted.
 */
export const readMuteStates = async (
  tx: Pick<Transaction, "select">,
  pointers: readonly AddressedPointer[],
): Promise<(NotificationMuteState | null)[]> => {
  const muted = await readMuteKeys(tx, pointers);
  return pointers.map((pointer) => {
    const taskId = mutableTaskId(pointer);
    if (taskId === null) {
      return null;
    }
    return muted.has(muteKey(pointer.userId, taskId))
      ? NOTIFICATION_MUTE_STATE.muted
      : NOTIFICATION_MUTE_STATE.unmuted;
  });
};

type OwnTask = {
  taskId: SafeId<"entity">;
  userId: SafeId<"user">;
};

/** A person's own mute of one task, for a query that joins it. */
export const ownTaskMute = ({ taskId, userId }: OwnTask) =>
  and(
    eq(notificationMutes.taskId, taskId),
    eq(notificationMutes.userId, userId),
  );
