import { Result } from "better-result";
import { and, asc, eq, gt, gte, inArray, lte, or } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import {
  booleanFromString,
  numberFromString,
} from "@stll/api-contract/http-input";
import { withBillingRead } from "@stll/permissions";

import { member, user } from "@/api/db/auth-schema";
import {
  expenseCategorySchema,
  timeEntryStatusSchema,
} from "@/api/db/billing-validators";
import {
  entityContextId,
  entityContextReference,
} from "@/api/db/entity-feature-policies";
import { expenses } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { expenseMoneyResponse } from "@/api/lib/billing/response-schemas";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  resourceIdSchema,
  userIdSchema,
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
import { brandPersistedExpenseId } from "@/api/lib/safe-id-boundaries";

const readExpensesQuerySchema = v.object({
  limit: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(LIMITS.expensesPageSizeMax),
      ),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
  userId: v.optional(userIdSchema),
  matterId: v.optional(resourceIdSchema("entity")),
  dateFrom: v.optional(apiDateSchema),
  dateTo: v.optional(apiDateSchema),
  status: v.optional(timeEntryStatusSchema),
  category: v.optional(expenseCategorySchema),
  billable: v.optional(booleanFromString()),
});

const config = {
  effect: "unverified",
  moneyResponse: expenseMoneyResponse,
  contract: "patch",
  description:
    "List expenses in a matter, earliest date first, with cursor pagination. " +
    "Filter by userId, work item (matterId), a date-incurred range " +
    "(dateFrom/dateTo, ISO YYYY-MM-DD), status, category, and billable. Each " +
    "item carries the amount in minor currency units, currency, category, " +
    "markup percentage, status, and the recording user's name.",
  permissions: withBillingRead({ workspace: ["read"] }),
  accountAccess: ACCOUNT_ACCESS.sandbox,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "billing_admin",
    consumesServices: false,
  },
  access: "read",
  query: readExpensesQuerySchema,
} satisfies WorkspaceHandlerConfig;

type ExpenseCursor = {
  dateIncurred: string;
  id: SafeId<"expense">;
};

const decodeExpenseCursor = (cursor: string): ExpenseCursor | null => {
  const parts = decodePaginationCursor(cursor);
  const dateIncurred = parts?.at(0);
  const id = parts?.at(1);

  if (
    !isDateOnlyPaginationCursorPart(dateIncurred) ||
    !isUuidPaginationCursorPart(id)
  ) {
    return null;
  }

  return { dateIncurred, id: brandPersistedExpenseId(id) };
};

const readExpenses = createSafeHandler(
  config,
  async function* ({ safeDb, session, workspaceId, query }) {
    const limit = normalizeTenantPageLimit(
      query.limit ?? LIMITS.expensesPageSizeDefault,
    );

    const conditions = [eq(expenses.workspaceId, workspaceId)];

    if (query.userId) {
      conditions.push(eq(expenses.userId, query.userId));
    }
    if (query.matterId) {
      conditions.push(eq(expenses.matterId, query.matterId));
    }
    if (query.dateFrom) {
      conditions.push(gte(expenses.dateIncurred, query.dateFrom));
    }
    if (query.dateTo) {
      conditions.push(lte(expenses.dateIncurred, query.dateTo));
    }
    if (query.status) {
      conditions.push(eq(expenses.status, query.status));
    }
    if (query.category) {
      conditions.push(eq(expenses.category, query.category));
    }
    if (query.billable !== undefined) {
      conditions.push(eq(expenses.billable, query.billable));
    }
    if (query.cursor) {
      const cursor = decodeExpenseCursor(query.cursor);

      if (!cursor) {
        return Result.err(
          new HandlerError({ status: 400, message: "Invalid cursor" }),
        );
      }

      const cursorCondition = or(
        gt(expenses.dateIncurred, cursor.dateIncurred),
        and(
          eq(expenses.dateIncurred, cursor.dateIncurred),
          gt(expenses.id, cursor.id),
        ),
      );

      if (cursorCondition) {
        conditions.push(cursorCondition);
      }
    }

    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: expenses.id,
            userId: expenses.userId,
            matterId: entityContextId(expenses.matterId),
            matterReference: entityContextReference(expenses.matterId),
            dateIncurred: expenses.dateIncurred,
            amount: expenses.amount,
            currency: expenses.currency,
            category: expenses.category,
            description: expenses.description,
            invoiceDescription: expenses.invoiceDescription,
            billable: expenses.billable,
            markup: expenses.markup,
            status: expenses.status,
            createdAt: expenses.createdAt,
            updatedAt: expenses.updatedAt,
          })
          .from(expenses)
          .where(and(...conditions))
          .orderBy(asc(expenses.dateIncurred), asc(expenses.id))
          .limit(limit + 1),
      ),
    );

    const page = createCursorPage({
      rows,
      limit,
      cursorForItem: (item) =>
        encodePaginationCursor([item.dateIncurred, item.id]),
    });

    // Batch-fetch user names
    const userIds = new Set<string>();
    for (const row of page.items) {
      if (row.userId) {
        userIds.add(row.userId);
      }
    }

    const usersResult =
      userIds.size > 0
        ? yield* Result.await(
            safeDb((tx) =>
              tx
                .select({ id: user.id, name: user.name })
                .from(member)
                .innerJoin(user, eq(member.userId, user.id))
                .where(
                  and(
                    eq(member.organizationId, session.activeOrganizationId),
                    inArray(member.userId, [...userIds]),
                  ),
                ),
            ),
          )
        : [];

    const userMap = new Map(usersResult.map((u) => [u.id, u.name]));

    return Result.ok({
      ...page,
      items: page.items.map((row) => ({
        id: row.id,
        userId: row.userId,
        matterId: row.matterId,
        matterReference: row.matterReference,
        dateIncurred: row.dateIncurred,
        amount: row.amount,
        currency: row.currency,
        category: row.category,
        description: row.description,
        invoiceDescription: row.invoiceDescription,
        billable: row.billable,
        markup: row.markup,
        status: row.status,
        userName: row.userId ? (userMap.get(row.userId) ?? null) : null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt?.toISOString() ?? null,
      })),
    });
  },
);

export default readExpenses;
