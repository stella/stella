import { Result } from "better-result";
import { asc, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { allOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db";
import { rateEntries, rateTables } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { rateTableOwnerCondition } from "@/api/lib/billing/rate-table-owner";
import type { RateTableOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedRateTableId } from "@/api/lib/safe-id-boundaries";

export const rateTablePageQueryEntries = {
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.rateTablesPageSizeMax),
      ),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
};

const readRateTablesQuerySchema = v.object(rateTablePageQueryEntries);

const rateTableCursor = createTimestampIdCursorCodec({
  column: rateTables.createdAt,
  brandId: brandPersistedRateTableId,
});

type ReadRateTablesOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  owner: RateTableOwner;
  query: { limit?: number | undefined; cursor?: string | undefined };
};

/** One owner's tables; the matter and rate-card list handlers share it. */
export const readRateTablesForOwner = async function* ({
  safeDb,
  organizationId,
  owner,
  query,
}: ReadRateTablesOptions) {
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.rateTablesPageSizeDefault,
  );
  const conditions = [rateTableOwnerCondition(organizationId, owner)];

  if (query.cursor) {
    const cursor = rateTableCursor.decode(query.cursor);

    if (!cursor) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_cursor",
          message: "Invalid cursor",
        }),
      );
    }

    const cursorCondition = rateTableCursor.keysetAfter({
      cursor,
      idColumn: rateTables.id,
      direction: "ascending",
    });

    if (cursorCondition) {
      conditions.push(cursorCondition);
    }
  }

  const { page, entryCounts } = yield* Result.await(
    safeDb(async (tx) => {
      const tables = await tx
        .select({
          id: rateTables.id,
          name: rateTables.name,
          currency: rateTables.currency,
          isDefault: rateTables.isDefault,
          createdAt: rateTables.createdAt,
          createdAtCursor: rateTableCursor.cursorValue.as("created_at_cursor"),
          updatedAt: rateTables.updatedAt,
        })
        .from(rateTables)
        .where(allOf(conditions))
        .orderBy(asc(rateTables.createdAt), asc(rateTables.id))
        .limit(limit + 1);

      const loadedPage = createCursorPage({
        rows: tables,
        limit,
        cursorForItem: (item) =>
          rateTableCursor.encode(item.createdAtCursor, item.id),
      });

      // Batch count entries per table in the same scoped transaction.
      const tableIds = loadedPage.items.map((table) => table.id);
      const countsMap = new Map<string, number>();

      if (tableIds.length > 0) {
        const counts = await tx
          .select({
            rateTableId: rateEntries.rateTableId,
            count: sql<number>`count(*)::int`.as("count"),
          })
          .from(rateEntries)
          .where(inArray(rateEntries.rateTableId, tableIds))
          .groupBy(rateEntries.rateTableId);

        for (const row of counts) {
          countsMap.set(row.rateTableId, row.count);
        }
      }

      return { page: loadedPage, entryCounts: countsMap };
    }),
  );

  return Result.ok({
    ...page,
    items: page.items.map((table) => ({
      id: table.id,
      name: table.name,
      currency: table.currency,
      isDefault: table.isDefault,
      entryCount: entryCounts.get(table.id) ?? 0,
      createdAt: table.createdAt.toISOString(),
      updatedAt: table.updatedAt.toISOString(),
    })),
  });
};

const readRateTables = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "List a matter's rate tables oldest first with cursor pagination, " +
      "returning each table's name, currency, default flag, and how many " +
      "rate lines it holds. Use rates.entries.list for the lines themselves " +
      "and rates.resolve for the rate that actually applies to a user on a " +
      "date.",
    permissions: BILLING_MATTER_READ_PERMISSION,
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "billing_admin",
      consumesServices: false,
    },
    access: "read",
    query: readRateTablesQuerySchema,
  },
  async function* ({ safeDb, session, workspaceId, query }) {
    return yield* readRateTablesForOwner({
      safeDb,
      organizationId: session.activeOrganizationId,
      owner: { scope: "matter", workspaceId },
      query,
    });
  },
);

export default readRateTables;
