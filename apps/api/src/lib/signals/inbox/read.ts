import { panic, Result } from "better-result";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { INBOX_ITEM_TYPE, INBOX_LIST } from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";
import { WORK_OBLIGATION_STATUS } from "@stll/api-contract/workflow-status";
import type { WorkObligationStatus } from "@stll/api-contract/workflow-status";

import { member, user } from "@/api/db/auth-schema";
import {
  signals,
  taskAssignees,
  workObligations,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import { rolesGranting } from "@/api/lib/permission-authorization";
import {
  brandPersistedEntityId,
  brandPersistedSignalId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import {
  INBOX_ITEM_COLUMNS,
  inboxCounts,
  inboxItems,
} from "@/api/lib/signals/inbox/items";
import type { InboxReader } from "@/api/lib/signals/inbox/items";
import { isInboxItem } from "@/api/lib/signals/inbox/marks";
import type { InboxItemRef } from "@/api/lib/signals/inbox/marks";
import { deployedTaskFeatures } from "@/api/lib/tasks/deployment-features";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

const cursorSchema = v.tuple([
  v.pipe(v.string(), v.maxLength(64)),
  v.pipe(v.string(), v.uuid()),
]);

/** Waiting rows read from the nearest day on; finished ones from the newest. */
const NEWEST_FIRST = {
  [INBOX_LIST.NEEDS_YOU]: false,
  [INBOX_LIST.LATER]: false,
  [INBOX_LIST.WITH_OTHERS]: false,
  [INBOX_LIST.DONE]: true,
} as const satisfies Record<InboxList, boolean>;

type InboxViewOptions = { view: InboxList; reader: InboxReader };

/** The rows of a view, each with its matter, to narrow and order. */
const selectRows = (
  tx: Pick<Transaction, "select">,
  { view, reader }: InboxViewOptions,
) =>
  tx
    .select({
      ...INBOX_ITEM_COLUMNS,
      snoozedUntil:
        view === INBOX_LIST.LATER
          ? sql<
              string | null
            >`to_char(item.snoozed_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
          : sql<null>`NULL`,
      cancelled:
        view === INBOX_LIST.DONE
          ? sql<boolean>`item.cancelled`
          : sql<boolean>`false`,
      restoreStatus:
        view === INBOX_LIST.DONE
          ? sql<
              "open" | "in_progress" | "in_review" | null
            >`item.restore_status`
          : sql<null>`NULL`,
      matterName: workspaces.name,
      matterColor: workspaces.color,
    })
    .from(inboxItems(view, reader))
    .leftJoin(workspaces, eq(workspaces.id, INBOX_ITEM_COLUMNS.workspaceId));

type InboxRow = Awaited<ReturnType<typeof selectRows>>[number];

/** Adds the people each row names and what its reader can do about it. */
const describeRows = async (
  tx: Pick<Transaction, "select" | "selectDistinctOn">,
  { view, reader }: InboxViewOptions,
  rows: readonly InboxRow[],
) => {
  const { governedWorkflow } = deployedTaskFeatures();
  const people = await readHolders(tx, reader.organizationId, rows);
  return rows.map(({ sortKey: _, passedOnBy, ...item }) => ({
    ...item,
    taskAction:
      item.type === INBOX_ITEM_TYPE.TASK &&
      item.finishable &&
      view === INBOX_LIST.NEEDS_YOU
        ? taskAction(
            governedWorkflow,
            people.owners.get(item.id),
            reader.userId,
          )
        : null,
    passedOnBy:
      passedOnBy === null ? null : (people.names.get(passedOnBy) ?? null),
    askedBy: nameOf(people, people.askers.get(item.id)),
    with: nameOf(people, people.holders.get(item.id)),
  }));
};

type ReadInboxItemOptions = InboxViewOptions & { item: InboxItemRef };

/** One item as its view lists it; null when the view does not hold it. */
export const readInboxItem = async (
  tx: Pick<Transaction, "select" | "selectDistinctOn">,
  { view, reader, item }: ReadInboxItemOptions,
) => {
  const rows = await selectRows(tx, { view, reader })
    .where(isInboxItem(item))
    .limit(1);
  const [found] = await describeRows(tx, { view, reader }, rows);
  return found ?? null;
};

type ReadInboxPageOptions = InboxViewOptions & {
  limit: number;
  cursor: string | undefined;
};

/** One page of a view, each row with its matter and the people it names. */
export const readInboxPage = async (
  tx: Pick<Transaction, "select" | "selectDistinctOn">,
  { view, reader, limit, cursor }: ReadInboxPageOptions,
) => {
  const after =
    cursor === undefined
      ? null
      : v.safeParse(cursorSchema, decodePaginationCursor(cursor));
  if (after !== null && !after.success) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "invalid_cursor",
        message: "Invalid cursor",
      }),
    );
  }
  const { sortKey, id } = INBOX_ITEM_COLUMNS;
  const direction = NEWEST_FIRST[view] ? desc : asc;
  const rows = await selectRows(tx, { view, reader })
    .where(
      after === null
        ? undefined
        : sql`(${sortKey}, ${id}) ${sql.raw(NEWEST_FIRST[view] ? "<" : ">")} (${after.output[0]} COLLATE "C", ${after.output[1]}::uuid)`,
    )
    .orderBy(direction(sortKey), direction(id))
    .limit(limit + 1);
  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) => encodePaginationCursor([item.sortKey, item.id]),
  });
  return Result.ok({
    ...page,
    items: await describeRows(tx, { view, reader }, page.items),
  });
};

type WorkOwner = { userId: string; status: WorkObligationStatus };

/** A collaborator can read a task while only its acknowledged owner can finish it. */
const taskAction = (
  governed: boolean,
  owner: WorkOwner | undefined,
  userId: SafeId<"user">,
): "done" | "acknowledge" | "open" => {
  if (!governed) {
    return "done";
  }
  if (owner?.userId !== userId) {
    return "open";
  }
  if (owner.status === WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT) {
    return "acknowledge";
  }
  return owner.status === WORK_OBLIGATION_STATUS.ACTIVE ? "done" : "open";
};

type Holders = {
  owners: ReadonlyMap<string, WorkOwner>;
  /** Who has each item now and can still open it, by item. */
  holders: ReadonlyMap<string, SafeId<"user">>;
  /** Who asked, for the requests among the items. */
  askers: ReadonlyMap<string, SafeId<"user">>;
  names: ReadonlyMap<string, string>;
};

const nameOf = ({ names }: Holders, userId: SafeId<"user"> | undefined) =>
  userId === undefined ? null : (names.get(userId) ?? null);

type HeldItem = {
  type: "task" | "signal";
  id: string;
  passedOnBy: SafeId<"user"> | null;
};

const readHolders = async (
  tx: Pick<Transaction, "select" | "selectDistinctOn">,
  organizationId: SafeId<"organization">,
  items: readonly HeldItem[],
): Promise<Holders> => {
  const taskIds = items
    .filter(({ type }) => type === INBOX_ITEM_TYPE.TASK)
    .map((item) => brandPersistedEntityId(item.id));
  const signalIds = items
    .filter(({ type }) => type === INBOX_ITEM_TYPE.SIGNAL)
    .map((item) => brandPersistedSignalId(item.id));
  const owners = new Map<string, WorkOwner>();
  const holders = new Map<string, SafeId<"user">>();
  const askers = new Map<string, SafeId<"user">>();
  if (taskIds.length > 0) {
    const assigned = await tx
      .selectDistinctOn([taskAssignees.entityId], {
        id: taskAssignees.entityId,
        userId: taskAssignees.userId,
      })
      .from(taskAssignees)
      .where(
        and(
          inArray(taskAssignees.entityId, taskIds),
          memberReachesMatterSql(
            { organizationId, userId: taskAssignees.userId },
            taskAssignees.workspaceId,
          ),
        ),
      )
      .orderBy(
        taskAssignees.entityId,
        asc(taskAssignees.createdAt),
        asc(taskAssignees.id),
      )
      .limit(taskIds.length);
    const owned = await tx
      .select({
        id: workObligations.entityId,
        userId: workObligations.ownerUserId,
        status: workObligations.status,
      })
      .from(workObligations)
      .where(
        and(
          inArray(workObligations.entityId, taskIds),
          memberReachesMatterSql(
            { organizationId, userId: workObligations.ownerUserId },
            workObligations.workspaceId,
          ),
        ),
      );
    for (const { id, userId, status } of owned) {
      if (userId !== null) {
        owners.set(id, { userId, status });
      }
    }
    // The one who answers for the work, or else who was put on it first.
    for (const { id, userId } of [...assigned, ...owned]) {
      if (userId !== null) {
        holders.set(id, brandPersistedUserId(userId));
      }
    }
  }
  if (signalIds.length > 0) {
    const rows = await tx
      .select({
        id: signals.id,
        assigneeUserId: signals.assigneeUserId,
        createdByUserId: signals.createdByUserId,
        // Without a matter it is for those who may triage, as in `inboxItems`.
        assigneeReads: sql<boolean>`coalesce(CASE
          WHEN ${signals.workspaceId} IS NULL
            THEN ${inArray(member.role, rolesGranting({ signal: ["triage"] }))}
          ELSE ${memberReachesMatterSql(
            { organizationId, userId: signals.assigneeUserId },
            signals.workspaceId,
          )}
        END, false)`,
      })
      .from(signals)
      .leftJoin(
        member,
        and(
          eq(member.userId, signals.assigneeUserId),
          eq(member.organizationId, organizationId),
        ),
      )
      .where(inArray(signals.id, signalIds));
    for (const { id, assigneeUserId, assigneeReads, createdByUserId } of rows) {
      if (assigneeUserId !== null && assigneeReads) {
        holders.set(id, brandPersistedUserId(assigneeUserId));
      }
      if (createdByUserId !== null) {
        askers.set(id, brandPersistedUserId(createdByUserId));
      }
    }
  }
  const userIds = new Set([
    ...holders.values(),
    ...askers.values(),
    ...items.map(({ passedOnBy }) => passedOnBy).filter((id) => id !== null),
  ]);
  const named =
    userIds.size === 0
      ? []
      : await tx
          .select({
            id: user.id,
            name: sql<string>`coalesce(nullif(trim(${user.name}), ''), ${user.email})`,
          })
          .from(user)
          .innerJoin(
            member,
            and(
              eq(member.userId, user.id),
              eq(member.organizationId, organizationId),
            ),
          )
          .where(inArray(user.id, [...userIds]));
  return {
    owners,
    holders,
    askers,
    names: new Map(named.map(({ id, name }) => [id, name])),
  };
};

/** How many rows each unfinished view has: the same relations, counted. */
export const countInboxItems = async (
  tx: Pick<Transaction, "select">,
  reader: InboxReader,
) => {
  const rows = await tx
    .select({
      needsYou: sql<number>`counts.needs_you`,
      later: sql<number>`counts.later`,
      withOthers: sql<number>`counts.with_others`,
    })
    .from(inboxCounts(reader));
  return rows.at(0) ?? panic("Inbox count returned no row");
};
