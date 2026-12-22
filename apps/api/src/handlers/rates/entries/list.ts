import { Result } from "better-result";
import { and, asc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { member, user } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db";
import { billingCodes, rateEntries, rateTables } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { rateTableOwnerCondition } from "@/api/lib/billing/rate-table-owner";
import type { RateTableOwner } from "@/api/lib/billing/rate-table-owner";
import { rateEntryMoneyResponse } from "@/api/lib/billing/response-schemas";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  resourceIdSchema,
  workspaceParams,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isDateOnlyPaginationCursorPart,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedRateEntryId } from "@/api/lib/safe-id-boundaries";

export const readRateEntriesQuerySchema = v.object({
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.rateEntriesPageSizeMax),
      ),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
});

const rateEntryParamsSchema = workspaceParams({
  rateTableId: resourceIdSchema("rateTable"),
});

type RateEntryCursor = {
  effectiveFrom: string;
  id: SafeId<"rateEntry">;
};

const decodeRateEntryCursor = (cursor: string): RateEntryCursor | null => {
  const parts = decodePaginationCursor(cursor);
  const effectiveFrom = parts?.at(0);
  const id = parts?.at(1);

  if (
    !isDateOnlyPaginationCursorPart(effectiveFrom) ||
    !isUuidPaginationCursorPart(id)
  ) {
    return null;
  }

  return { effectiveFrom, id: brandPersistedRateEntryId(id) };
};

type ReadRateEntriesOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  owner: RateTableOwner;
  rateTableId: SafeId<"rateTable">;
  query: v.InferOutput<typeof readRateEntriesQuerySchema>;
};

/** One table's lines for any owner; the matter and rate-card handlers share it. */
export const readRateEntriesForOwner = async function* ({
  safeDb,
  organizationId,
  owner,
  rateTableId,
  query,
}: ReadRateEntriesOptions) {
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.rateEntriesPageSizeDefault,
  );
  const conditions = [eq(rateEntries.rateTableId, rateTableId)];

  if (query.cursor) {
    const cursor = decodeRateEntryCursor(query.cursor);

    if (!cursor) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_cursor",
          message: "Invalid cursor",
        }),
      );
    }

    const cursorCondition = or(
      gt(rateEntries.effectiveFrom, cursor.effectiveFrom),
      and(
        eq(rateEntries.effectiveFrom, cursor.effectiveFrom),
        gt(rateEntries.id, cursor.id),
      ),
    );

    if (cursorCondition) {
      conditions.push(cursorCondition);
    }
  }

  const loaded = yield* Result.await(
    safeDb(async (tx) => {
      const tables = await tx
        .select({ id: rateTables.id })
        .from(rateTables)
        .where(
          and(
            eq(rateTables.id, rateTableId),
            rateTableOwnerCondition(organizationId, owner),
          ),
        )
        .limit(1);

      if (tables.length === 0) {
        return null;
      }

      const rows = await tx
        .select({
          id: rateEntries.id,
          userId: rateEntries.userId,
          role: rateEntries.role,
          activityCodeId: rateEntries.activityCodeId,
          activityCode: billingCodes.code,
          activityLabel: billingCodes.label,
          hourlyRate: rateEntries.hourlyRate,
          effectiveFrom: rateEntries.effectiveFrom,
          effectiveTo: rateEntries.effectiveTo,
          createdAt: rateEntries.createdAt,
        })
        .from(rateEntries)
        .leftJoin(
          billingCodes,
          and(
            eq(billingCodes.id, rateEntries.activityCodeId),
            or(
              eq(billingCodes.workspaceId, rateEntries.workspaceId),
              isNull(billingCodes.workspaceId),
            ),
          ),
        )
        .where(allOf(conditions))
        .orderBy(asc(rateEntries.effectiveFrom), asc(rateEntries.id))
        .limit(limit + 1);

      const loadedPage = createCursorPage({
        rows,
        limit,
        cursorForItem: (item) =>
          encodePaginationCursor([item.effectiveFrom, item.id]),
      });

      const userIds = new Set<string>();
      for (const row of loadedPage.items) {
        if (row.userId) {
          userIds.add(row.userId);
        }
      }

      let usersResult: {
        id: string;
        image: string | null;
        name: string;
      }[] = [];
      if (userIds.size > 0) {
        const organizationMembers = tx
          .select({ userId: member.userId })
          .from(member)
          .where(
            and(
              inArray(member.userId, [...userIds]),
              eq(member.organizationId, organizationId),
            ),
          )
          .groupBy(member.userId)
          .as("organization_members");

        usersResult = await tx
          .select({ id: user.id, image: user.image, name: user.name })
          .from(organizationMembers)
          .innerJoin(user, eq(organizationMembers.userId, user.id));
      }

      return { page: loadedPage, usersResult };
    }),
  );

  if (loaded === null) {
    return Result.ok({
      items: [],
      limit,
      nextCursor: null,
    });
  }

  const { page, usersResult } = loaded;
  const userMap = new Map<string, { image: string | null; name: string }>();
  for (const u of usersResult) {
    userMap.set(u.id, { image: u.image, name: u.name });
  }

  return Result.ok({
    ...page,
    items: page.items.map((row) => ({
      id: row.id,
      userId: row.userId,
      role: row.role,
      activityCodeId: row.activityCodeId,
      activityCode: row.activityCode,
      activityLabel: row.activityLabel,
      hourlyRate: row.hourlyRate,
      effectiveFrom: row.effectiveFrom,
      effectiveTo: row.effectiveTo,
      userImage: row.userId ? (userMap.get(row.userId)?.image ?? null) : null,
      userName: row.userId ? (userMap.get(row.userId)?.name ?? null) : null,
      createdAt: row.createdAt.toISOString(),
    })),
  });
};

const readRateEntries = createSafeHandler(
  {
    effect: "unverified",
    moneyResponse: rateEntryMoneyResponse,
    contract: "patch",
    description:
      "List the rate lines of one rate table, earliest effective-from first, " +
      "with cursor pagination. Each line carries the hourly rate in minor " +
      "currency units, its effective dates, and its person or organization role selector " +
      "and optional activityCodeId (all null for the table fallback). A rate table that does not exist in " +
      "this matter returns an empty page rather than an error.",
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
    params: rateEntryParamsSchema,
    query: readRateEntriesQuerySchema,
  },
  async function* ({ safeDb, workspaceId, session, params, query }) {
    return yield* readRateEntriesForOwner({
      safeDb,
      organizationId: session.activeOrganizationId,
      owner: { scope: "matter", workspaceId },
      rateTableId: params.rateTableId,
      query,
    });
  },
);

export default readRateEntries;
