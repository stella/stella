import { panic, Result } from "better-result";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { INBOX_ITEM_TYPE, INBOX_LIST } from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";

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

type ReadInboxPageOptions = {
  view: InboxList;
  reader: InboxReader;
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
  const rows = await tx
    .select({
      ...INBOX_ITEM_COLUMNS,
      matterName: workspaces.name,
      matterColor: workspaces.color,
    })
    .from(inboxItems(view, reader))
    .leftJoin(workspaces, eq(workspaces.id, INBOX_ITEM_COLUMNS.workspaceId))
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
  const people = await readHolders(tx, reader.organizationId, page.items);
  return Result.ok({
    ...page,
    items: page.items.map(({ sortKey: _, passedOnBy, ...item }) => ({
      ...item,
      passedOnBy:
        passedOnBy === null ? null : (people.names.get(passedOnBy) ?? null),
      askedBy: nameOf(people, people.askers.get(item.id)),
      with: nameOf(people, people.holders.get(item.id)),
    })),
  });
};

type Holders = {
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
