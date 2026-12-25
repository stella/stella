import { panic, Result } from "better-result";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";
import type { ListItemType } from "@stll/api-contract/entity-options";
import { numberFromString } from "@stll/api-contract/http-input";

import { member, user } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import {
  entities,
  fields,
  legalListColumns,
  legalListFactDetails,
  legalListItemReviews,
  legalListItems,
  legalListItemSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { projectListFactDetails } from "@/api/lib/auth/feature-access/list-eligibility";
import { avtViewAccessStatus } from "@/api/lib/auth/feature-access/view-eligibility";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { LIMITS } from "@/api/lib/limits";
import { DATED_LIST_ITEM_TYPES } from "@/api/lib/lists/fact-details";
import { readFactTiers } from "@/api/lib/lists/fact-tiers";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isDateOnlyPaginationCursorPart,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedEntityId } from "@/api/lib/safe-id-boundaries";

const paramsSchema = workspaceParams({ listId: resourceIdSchema("legalList") });

const LIST_ITEM_ORDERS = ["position", "date"] as const;
type ListItemOrder = (typeof LIST_ITEM_ORDERS)[number];

const querySchema = v.object({
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.legalListItemsPageSizeMax),
      ),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
  order: v.optional(v.picklist(LIST_ITEM_ORDERS)),
});

const config = {
  effect: "unverified",
  contract: "patch",
  featureAccess: { type: "required", featureId: LEGAL_LISTS_FEATURE_ID },
  description:
    "List one list's items with cursor pagination. `order` is `position` " +
    "(list order, the default) or `date`: when the item happened, else when " +
    "it is due, earliest first and items without a date last. A cursor " +
    "continues only the order it came from. Each item " +
    "carries its name, item type, task status, priority, due date, section, " +
    "position, description, and review status. `verified` says when a " +
    "verified item was last checked and by whom (`member` with the name, or " +
    "`former` when their account or membership is gone); it is null for an " +
    "item that is not verified. Each item also carries the values it holds for " +
    "the properties the list binds as columns. A fact item also carries its " +
    "evidential detail (date and precision, evidence kind, medium, " +
    "confidence and interpretation note), null until it is set, and an " +
    "event its date alone; a fact also carries " +
    "its first source (document id, document name, locator), null when it " +
    "has none, and its tier: `document` when a source records it, " +
    "`testimony` when its sources are only witness accounts, `unsourced` " +
    "without a source (null for other items and for a caller without list " +
    "verification).",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "workspace_schema",
    consumesServices: false,
  },
  params: paramsSchema,
  query: querySchema,
} satisfies WorkspaceHandlerConfig;

const sourceDocument = alias(entities, "source_document");

/** When an item happened, else when it is due. A type without a date of its
 *  own keeps the one it had stored, unread: see `shownDetails`. */
const itemDate = sql<
  string | null
>`coalesce(CASE WHEN ${inArray(entities.listItemType, [...DATED_LIST_ITEM_TYPES])} THEN ${legalListFactDetails.occurredOn} END, ${entities.dueDate})`;

type ItemPlace = { position: string; id: SafeId<"entity"> };

type ItemCursor =
  | (ItemPlace & { order: "position" })
  | (ItemPlace & { order: "date"; date: string | null });

const parseItemPlace = (parts: readonly unknown[]): ItemPlace | null => {
  const [position, id] = parts;
  if (
    parts.length !== 2 ||
    typeof position !== "string" ||
    !isUuidPaginationCursorPart(id)
  ) {
    return null;
  }
  return { position, id: brandPersistedEntityId(id) };
};

/** Null for a malformed cursor and for one made under the other order: a date
 *  cursor starts with its order, a position cursor is the place alone. */
const decodeCursor = (
  value: string,
  order: ListItemOrder,
): ItemCursor | null => {
  const parts = decodePaginationCursor(value);
  if (parts === null) {
    return null;
  }
  if (order === "position") {
    const place = parseItemPlace(parts);
    return place && { order, ...place };
  }
  const [madeUnder, date, ...rest] = parts;
  const place = parseItemPlace(rest);
  if (
    place === null ||
    madeUnder !== order ||
    (date !== null && !isDateOnlyPaginationCursorPart(date))
  ) {
    return null;
  }
  return { order, date, ...place };
};

type EncodableItem = ItemPlace & {
  dueDate: string | null;
  factDetails: { occurredOn: string | null } | null;
};

const encodeCursor = (
  { id, position, dueDate, factDetails }: EncodableItem,
  order: ListItemOrder,
) =>
  order === "position"
    ? encodePaginationCursor([position, id])
    : // The same value the page was sorted by: see `itemDate`.
      encodePaginationCursor([
        order,
        factDetails?.occurredOn ?? dueDate,
        position,
        id,
      ]);

const afterCursor = (cursor: ItemCursor) => {
  const laterPlace = or(
    gt(legalListItems.position, cursor.position),
    and(
      eq(legalListItems.position, cursor.position),
      gt(legalListItems.entityId, cursor.id),
    ),
  );
  if (cursor.order === "position") {
    return laterPlace;
  }
  if (cursor.date === null) {
    return and(isNull(itemDate), laterPlace);
  }
  return or(
    gt(itemDate, cursor.date),
    and(eq(itemDate, cursor.date), laterPlace),
    isNull(itemDate),
  );
};

const itemPlaceOrder = sql`${legalListItems.position} asc, ${legalListItems.entityId} asc`;
const itemOrderBy = {
  position: itemPlaceOrder,
  date: sql`${itemDate} asc nulls last, ${itemPlaceOrder}`,
} satisfies Record<ListItemOrder, SQL>;

type PageItemIdsArgs = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  conditions: SQL[];
  limit: number;
};

/**
 * The page's items by date. No index holds a date read from two tables, so
 * this sorts the whole list; picking the ids first keeps the per-item source
 * and review lookups to the page.
 */
const datedPageItemIds = ({
  tx,
  workspaceId,
  conditions,
  limit,
}: PageItemIdsArgs) =>
  tx
    .select({ id: legalListItems.entityId })
    .from(legalListItems)
    .innerJoin(
      entities,
      and(
        eq(entities.id, legalListItems.entityId),
        eq(entities.workspaceId, workspaceId),
        eq(entities.kind, "task"),
      ),
    )
    .leftJoin(
      legalListFactDetails,
      and(
        eq(legalListFactDetails.itemEntityId, legalListItems.entityId),
        eq(legalListFactDetails.workspaceId, workspaceId),
      ),
    )
    .where(allOf(conditions))
    .orderBy(itemOrderBy.date)
    .limit(limit);

type ReadListPropertyIdsOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  listId: SafeId<"legalList">;
};

const readListPropertyIds = async ({
  tx,
  workspaceId,
  listId,
}: ReadListPropertyIdsOptions) => {
  const columns = await readBounded(
    tx
      .select({ propertyId: legalListColumns.propertyId })
      .from(legalListColumns)
      .where(
        and(
          eq(legalListColumns.workspaceId, workspaceId),
          eq(legalListColumns.listId, listId),
        ),
      )
      .orderBy(asc(legalListColumns.position)),
    LIMITS.legalListColumnsPerList,
  );
  switch (columns.type) {
    case "complete":
      return columns.rows.map((column) => column.propertyId);
    case "overflow":
      return panic("List columns exceed the per-list limit", {
        listId,
        cap: columns.cap,
      });
    default:
      columns satisfies never;
      return panic("Unexpected bounded list column result");
  }
};

/** The detail row's join key is read only to tell a match from no row. */
const withoutJoinKey = <T extends { itemEntityId: unknown }>(
  details: T | null,
): Omit<T, "itemEntityId"> | null => {
  if (details === null) {
    return null;
  }
  const { itemEntityId: _matched, ...rest } = details;
  return rest;
};

type LastVerificationArgs = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
};

/** An item's oldest source that nobody rejected, joined to the item's row. */
const firstListedSource = ({
  tx,
  workspaceId,
}: Pick<LastVerificationArgs, "tx" | "workspaceId">) =>
  tx
    .select({
      documentId: legalListItemSources.sourceEntityId,
      documentName: sourceDocument.name,
      locator: legalListItemSources.locator,
    })
    .from(legalListItemSources)
    .innerJoin(
      sourceDocument,
      and(
        eq(sourceDocument.id, legalListItemSources.sourceEntityId),
        eq(sourceDocument.workspaceId, legalListItemSources.workspaceId),
      ),
    )
    .where(
      and(
        eq(legalListItemSources.workspaceId, workspaceId),
        eq(legalListItemSources.itemEntityId, legalListItems.entityId),
        eq(legalListItemSources.listId, legalListItems.listId),
        ne(legalListItemSources.verificationStatus, "rejected"),
      ),
    )
    .orderBy(asc(legalListItemSources.createdAt), asc(legalListItemSources.id))
    .limit(1)
    .as("first_source");

/**
 * The review a verified item's status comes from, joined to the item's own
 * row. The item says whether it is verified now, so an earlier verification
 * never outlives a later decision against it. Joining through membership
 * leaves the reviewer's columns null once they are gone.
 */
const lastVerification = ({
  tx,
  workspaceId,
  organizationId,
}: LastVerificationArgs) =>
  tx
    .select({
      reviewId: legalListItemReviews.id,
      at: legalListItemReviews.createdAt,
      memberId: member.userId,
      memberName: user.name,
      memberEmail: user.email,
    })
    .from(legalListItemReviews)
    .leftJoin(
      member,
      and(
        eq(member.userId, legalListItemReviews.reviewerId),
        eq(member.organizationId, organizationId),
      ),
    )
    .leftJoin(user, eq(user.id, member.userId))
    .where(
      and(
        eq(legalListItems.reviewStatus, "verified"),
        eq(legalListItemReviews.workspaceId, workspaceId),
        eq(legalListItemReviews.itemEntityId, legalListItems.entityId),
        eq(legalListItemReviews.listId, legalListItems.listId),
        eq(legalListItemReviews.decision, "verified"),
      ),
    )
    .orderBy(
      desc(legalListItemReviews.createdAt),
      desc(legalListItemReviews.id),
    )
    .limit(1)
    .as("last_verification");

type Verification = {
  at: Date;
  by: { type: "member"; id: string; name: string } | { type: "former" };
};

type VerificationRow = {
  at: Date;
  memberId: string | null;
  memberName: string | null;
  memberEmail: string | null;
};

const verificationOf = (
  { id, reviewStatus }: { id: SafeId<"entity">; reviewStatus: string },
  row: VerificationRow | null,
): Verification | null => {
  if (reviewStatus !== "verified") {
    return null;
  }
  if (row === null) {
    return panic(`Verified list item ${id} has no verifying review`);
  }
  // Sign-up by email code stores an empty name; the email stands in for it.
  const name = row.memberName?.trim() || row.memberEmail;
  return {
    at: row.at,
    by:
      row.memberId === null || name === null
        ? { type: "former" }
        : { type: "member", id: row.memberId, name },
  };
};

type StoredDetails = Pick<
  typeof legalListFactDetails.$inferSelect,
  | "scoring"
  | "confidence"
  | "occurredOn"
  | "occurredOnPrecision"
  | "evidenceKind"
  | "medium"
  | "interpretationNote"
>;

/** The stored detail an item shows as the type it is now: all of a fact's,
 *  the date of an event, none of any other. Changing the type loses nothing;
 *  changing it back shows the rest again. */
const shownDetails = (
  itemType: ListItemType | null,
  details: StoredDetails | null,
  accessStatus: "available" | "unavailable",
) => {
  if (details === null) {
    return null;
  }
  if (itemType === LIST_ITEM_TYPE.FACT) {
    return projectListFactDetails(details, accessStatus);
  }
  if (itemType !== LIST_ITEM_TYPE.EVENT || details.occurredOn === null) {
    return null;
  }
  return {
    occurredOn: details.occurredOn,
    occurredOnPrecision: details.occurredOnPrecision,
    evidenceKind: null,
    medium: null,
    confidence: null,
    interpretationNote: null,
  };
};

type ReadPageTiersArgs = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  listId: SafeId<"legalList">;
  rows: readonly { id: SafeId<"entity">; itemType: string | null }[];
  accessStatus: "available" | "unavailable";
};

/** Each fact's tier on the page, for a caller who may see verification
 *  detail; null for any other caller. */
const readPageTiers = async ({
  tx,
  workspaceId,
  listId,
  rows,
  accessStatus,
}: ReadPageTiersArgs) =>
  accessStatus === "available"
    ? await readFactTiers({
        tx,
        workspaceId,
        listId,
        factIds: rows
          .filter((row) => row.itemType === LIST_ITEM_TYPE.FACT)
          .map((row) => row.id),
      })
    : null;

const readListItems = createSafeHandler(config, async function* (context) {
  const { safeDb, workspaceId, params, query } = context;
  const accessStatus = avtViewAccessStatus({
    snapshot: context.featureAccessSnapshot,
    organizationId: context.session.activeOrganizationId,
    userId: context.user.id,
  });
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.legalListItemsPageSizeDefault,
  );
  const conditions = [
    eq(legalListItems.workspaceId, workspaceId),
    eq(legalListItems.listId, params.listId),
  ];

  const order = query.order ?? "position";
  if (query.cursor) {
    const cursor = decodeCursor(query.cursor, order);
    const cursorCondition = cursor && afterCursor(cursor);
    if (!cursorCondition) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid cursor" }),
      );
    }
    conditions.push(cursorCondition);
  }

  const result = yield* Result.await(
    safeDb(async (tx) => {
      const list = await tx.query.legalLists.findFirst({
        where: {
          id: { eq: params.listId },
          workspaceId: { eq: workspaceId },
        },
        columns: { id: true },
      });
      if (!list) {
        return null;
      }

      const firstSource = firstListedSource({ tx, workspaceId });

      const verification = lastVerification({
        tx,
        workspaceId,
        organizationId: context.session.activeOrganizationId,
      });

      const [rows, propertyIds] = await Promise.all([
        tx
          .select({
            id: entities.id,
            name: entities.name,
            itemType: entities.listItemType,
            status: entities.status,
            priority: entities.priority,
            dueDate: entities.dueDate,
            sectionId: legalListItems.sectionId,
            position: legalListItems.position,
            description: legalListItems.description,
            reviewStatus: legalListItems.reviewStatus,
            createdAt: legalListItems.createdAt,
            updatedAt: legalListItems.updatedAt,
            // Drizzle reads a left-joined object as absent when all of its
            // columns are NULL; the join key is never NULL on a matched row.
            factDetails: {
              itemEntityId: legalListFactDetails.itemEntityId,
              scoring: legalListFactDetails.scoring,
              confidence: legalListFactDetails.confidence,
              occurredOn: legalListFactDetails.occurredOn,
              occurredOnPrecision: legalListFactDetails.occurredOnPrecision,
              evidenceKind: legalListFactDetails.evidenceKind,
              medium: legalListFactDetails.medium,
              interpretationNote: legalListFactDetails.interpretationNote,
            },
            firstSource: {
              documentId: firstSource.documentId,
              documentName: firstSource.documentName,
              locator: firstSource.locator,
            },
            verification: {
              reviewId: verification.reviewId,
              at: verification.at,
              memberId: verification.memberId,
              memberName: verification.memberName,
              memberEmail: verification.memberEmail,
            },
          })
          .from(legalListItems)
          .innerJoin(
            entities,
            and(
              eq(entities.id, legalListItems.entityId),
              eq(entities.workspaceId, workspaceId),
              eq(entities.kind, "task"),
            ),
          )
          // At most one detail row per item (keyed by the item), so the
          // join never multiplies the page.
          .leftJoin(
            legalListFactDetails,
            and(
              eq(legalListFactDetails.itemEntityId, legalListItems.entityId),
              eq(legalListFactDetails.workspaceId, workspaceId),
            ),
          )
          // Every source row has a document, so this matches whenever the
          // subquery found one, and the nested object carries the key.
          .leftJoinLateral(firstSource, isNotNull(firstSource.documentId))
          .leftJoinLateral(verification, isNotNull(verification.reviewId))
          .where(
            order === "position"
              ? allOf(conditions)
              : and(
                  eq(legalListItems.workspaceId, workspaceId),
                  eq(legalListItems.listId, params.listId),
                  inArray(
                    legalListItems.entityId,
                    datedPageItemIds({
                      tx,
                      workspaceId,
                      conditions,
                      limit: limit + 1,
                    }),
                  ),
                ),
          )
          .orderBy(itemOrderBy[order])
          .limit(limit + 1),
        readListPropertyIds({ tx, workspaceId, listId: params.listId }),
      ]);
      const entityIds = rows.map((row) => row.id);
      const tiers = await readPageTiers({
        tx,
        workspaceId,
        listId: params.listId,
        rows,
        accessStatus,
      });
      const withTier = <T extends { id: SafeId<"entity"> }>(row: T) => ({
        ...row,
        sourceTier: tiers?.get(row.id) ?? null,
      });
      if (entityIds.length === 0 || propertyIds.length === 0) {
        return rows.map((row) => withTier({ ...row, customFields: [] }));
      }
      const fieldRows = await tx
        .select({
          entityId: entities.id,
          propertyId: fields.propertyId,
          content: fields.content,
        })
        .from(fields)
        .innerJoin(
          entities,
          and(
            eq(entities.currentVersionId, fields.entityVersionId),
            eq(entities.workspaceId, workspaceId),
            inArray(entities.id, entityIds),
          ),
        )
        .where(
          and(
            eq(fields.workspaceId, workspaceId),
            inArray(fields.propertyId, propertyIds),
          ),
        );
      // Seeded with every page row so an item without field values still
      // has an entry and a miss on lookup is an invariant breach.
      const fieldsByEntity = new Map<string, typeof fieldRows>(
        entityIds.map((id) => [id, []]),
      );
      for (const field of fieldRows) {
        (
          fieldsByEntity.get(field.entityId) ??
          panic(`Field for unselected entity ${field.entityId}`)
        ).push(field);
      }
      return rows.map((row) =>
        withTier({
          ...row,
          customFields:
            fieldsByEntity.get(row.id) ??
            panic(`Entity ${row.id} missing from field grouping`),
        }),
      );
    }),
  );

  if (!result) {
    return Result.err(
      new HandlerError({ status: 404, message: "List not found" }),
    );
  }

  return Result.ok(
    createCursorPage({
      rows: result.map(({ verification, ...row }) => ({
        ...row,
        verified: verificationOf(row, verification),
        factDetails: shownDetails(
          row.itemType,
          withoutJoinKey(row.factDetails),
          accessStatus,
        ),
      })),
      limit,
      cursorForItem: (item) => encodeCursor(item, order),
    }),
  );
});

export default readListItems;
