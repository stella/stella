import { Result } from "better-result";
import { and, asc, eq, gt, gte, isNotNull, lte, or } from "drizzle-orm";
import * as v from "valibot";

import { API_CALENDAR_DATE_CHECK } from "@stll/api-contract/api-date";
import {
  booleanFromString,
  numberFromString,
} from "@stll/api-contract/http-input";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import {
  timeEntrySourceSchema,
  timeEntryStatusSchema,
} from "@/api/db/billing-validators";
import { lifecycleIs } from "@/api/db/literal-comparison";
import { allOf } from "@/api/db/predicates";
import { timeEntries } from "@/api/db/schema";
import {
  timeEntryContextColumns,
  timeEntryReadColumns,
} from "@/api/handlers/time-entries/time-entry-columns";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { timeEntryPageMoneyResponse } from "@/api/lib/billing/response-schemas";
import { canApproveTimeEntries } from "@/api/lib/billing/time-entry-authorization";
import { isTimekeeper } from "@/api/lib/billing/timekeeper-filter";
import {
  selectTimekeeperNames,
  timekeeperIdsOf,
} from "@/api/lib/billing/timekeeper-names";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  resourceIdSchema,
  userIdSchema,
  withDescription,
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
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import {
  brandPersistedTimeEntryId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";

type TimeEntryRow = typeof timeEntries.$inferSelect;

// Columns intentionally not sent to the client.
const UNPROJECTED_TIME_ENTRY_LIST_COLUMNS = [
  // Import provenance is reserved for the time-entry import contract.
  "externalSource",
  "externalId",
  "externalChangeKey",
  "importedAt",
  // Tenant scope, implied by the caller's active organization.
  "organizationId",
  // The route is already scoped to one workspace via params.workspaceId.
  "workspaceId",
  // Invoicing and split bookkeeping; the list reports billing through
  // `status`, and a split entry reads as an ordinary entry.
  "invoiceId",
  "invoiceAttachment",
  "splitGroupId",
] as const satisfies readonly (keyof TimeEntryRow)[];

// The query below selects exactly `timeEntryReadColumns`, so its keys are the
// columns this list projects.
type TimeEntryListItem = typeof timeEntryReadColumns;

// Totality guard, bidirectional: every schema column must be projected onto
// the response or explicitly excused above, and the projection cannot carry
// a field that traces back to no real column.
type MissingProjectedTimeEntryListColumn = UnprojectedColumns<
  TimeEntryRow,
  TimeEntryListItem,
  (typeof UNPROJECTED_TIME_ENTRY_LIST_COLUMNS)[number]
>;
type UnexpectedProjectedTimeEntryListColumn = UnbackedProjectionKeys<
  TimeEntryRow,
  TimeEntryListItem,
  (typeof UNPROJECTED_TIME_ENTRY_LIST_COLUMNS)[number]
>;

true satisfies MissingProjectedTimeEntryListColumn extends never ? true : never;
true satisfies UnexpectedProjectedTimeEntryListColumn extends never
  ? true
  : never;

const readTimeEntriesQuerySchema = v.object({
  limit: v.optional(
    v.pipe(
      numberFromString(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(LIMITS.timeEntriesPageSizeMax),
        ),
      ),
      v.description("Max entries to return"),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
  userId: v.optional(
    withDescription(userIdSchema, "List only entries recorded by this user"),
  ),
  scope: v.optional(
    v.pipe(
      v.literal("me"),
      v.description("List only entries recorded by the signed-in user"),
    ),
  ),
  workItemId: v.optional(
    resourceIdSchema("entity", {
      description:
        "List only entries carrying this optional document, folder, or task context",
    }),
  ),
  dateFrom: v.optional(
    v.pipe(
      v.string(),
      v.isoDate(),
      API_CALENDAR_DATE_CHECK,
      v.description(
        "List only entries worked on or after this ISO date (YYYY-MM-DD)",
      ),
    ),
  ),
  dateTo: v.optional(
    v.pipe(
      v.string(),
      v.isoDate(),
      API_CALENDAR_DATE_CHECK,
      v.description(
        "List only entries worked on or before this ISO date (YYYY-MM-DD)",
      ),
    ),
  ),
  status: v.optional(
    withDescription(
      timeEntryStatusSchema,
      "List only entries with this status",
    ),
  ),
  source: v.optional(timeEntrySourceSchema),
  billable: v.optional(booleanFromString()),
  hasActiveTimer: v.optional(booleanFromString()),
});

type TimeEntryCursor = {
  dateWorked: string;
  id: SafeId<"timeEntry">;
};

const decodeTimeEntryCursor = (cursor: string): TimeEntryCursor | null => {
  const parts = decodePaginationCursor(cursor);
  const dateWorked = parts?.at(0);
  const id = parts?.at(1);

  if (
    !isDateOnlyPaginationCursorPart(dateWorked) ||
    !isUuidPaginationCursorPart(id)
  ) {
    return null;
  }

  return { dateWorked, id: brandPersistedTimeEntryId(id) };
};

const readTimeEntries = createSafeHandler(
  {
    effect: "unverified",
    moneyResponse: timeEntryPageMoneyResponse,
    contract: "patch",
    description:
      "List time entries in a matter, optionally filtered by workItemId " +
      "(the document, folder, or task providing context), userId or scope=me, " +
      "a date-worked range (dateFrom/dateTo, ISO YYYY-MM-DD), and status. Returns each " +
      "entry's id, entity, user, date, minutes, rate (minor currency " +
      "units; null without billing access), currency, narrative, and status.",
    permissions: { timeEntry: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    mcp: { type: "tool", name: "list_time_entries" },
    access: "read",
    query: readTimeEntriesQuerySchema,
  },
  async function* ({
    memberRole,
    safeDb,
    session,
    user: currentUser,
    workspaceId,
    query,
  }) {
    const limit = normalizeTenantPageLimit(
      query.limit ?? LIMITS.timeEntriesPageSizeDefault,
    );
    const canReviewMatterEntries = canApproveTimeEntries(memberRole);

    const conditions = [eq(timeEntries.workspaceId, workspaceId)];

    const requestedUserId = query.userId;
    if (query.scope === "me" && requestedUserId) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "scope and userId cannot be combined",
        }),
      );
    }

    if (query.scope === "me") {
      conditions.push(eq(timeEntries.userId, currentUser.id));
    } else if (requestedUserId) {
      if (!canReviewMatterEntries && requestedUserId !== currentUser.id) {
        return Result.err(
          new HandlerError({ status: 403, message: "Forbidden" }),
        );
      }

      const timekeeperId = brandPersistedUserId(requestedUserId);
      const known = yield* Result.await(
        safeDb(
          async (tx) =>
            await isTimekeeper(tx, {
              organizationId: session.activeOrganizationId,
              userId: timekeeperId,
            }),
        ),
      );
      if (!known) {
        return Result.err(
          new HandlerError({ status: 404, message: "User not found" }),
        );
      }
      conditions.push(eq(timeEntries.userId, timekeeperId));
    } else if (!canReviewMatterEntries) {
      conditions.push(eq(timeEntries.userId, currentUser.id));
    }

    if (query.workItemId) {
      conditions.push(eq(timeEntries.workItemId, query.workItemId));
    }
    if (query.dateFrom) {
      conditions.push(gte(timeEntries.dateWorked, query.dateFrom));
    }
    if (query.dateTo) {
      conditions.push(lte(timeEntries.dateWorked, query.dateTo));
    }
    if (query.status) {
      conditions.push(lifecycleIs(timeEntries.status, query.status));
    }
    if (query.source) {
      conditions.push(eq(timeEntries.source, query.source));
    }
    if (query.billable !== undefined) {
      conditions.push(eq(timeEntries.billable, query.billable));
    }
    if (query.hasActiveTimer) {
      conditions.push(isNotNull(timeEntries.timerStartedAt));
    }
    if (query.cursor) {
      const cursor = decodeTimeEntryCursor(query.cursor);

      if (!cursor) {
        return Result.err(
          new HandlerError({ status: 400, message: "Invalid cursor" }),
        );
      }

      const cursorCondition = or(
        gt(timeEntries.dateWorked, cursor.dateWorked),
        and(
          eq(timeEntries.dateWorked, cursor.dateWorked),
          gt(timeEntries.id, cursor.id),
        ),
      );

      if (cursorCondition) {
        conditions.push(cursorCondition);
      }
    }

    const { page, usersResult } = yield* Result.await(
      safeDb(async (tx) => {
        const rows = await tx
          .select({ ...timeEntryReadColumns, ...timeEntryContextColumns })
          .from(timeEntries)
          .where(allOf(conditions))
          .orderBy(asc(timeEntries.dateWorked), asc(timeEntries.id))
          .limit(limit + 1);

        const loadedPage = createCursorPage({
          rows,
          limit,
          cursorForItem: (item) =>
            encodePaginationCursor([item.dateWorked, item.id]),
        });

        // Batch-fetch user names in the same scoped transaction.
        const userIds = timekeeperIdsOf(loadedPage.items);
        const loadedUsers =
          userIds.size > 0
            ? await selectTimekeeperNames(tx, {
                organizationId: session.activeOrganizationId,
                userIds,
              })
            : [];
        return { page: loadedPage, usersResult: loadedUsers };
      }),
    );

    const userMap = new Map(usersResult.map((u) => [u.id, u.name]));

    return Result.ok({
      ...page,
      items: page.items.map((row) => ({
        id: row.id,
        userId: row.userId,
        workItemId: row.workItemId,
        workItemReference: row.workItemReference,
        dateWorked: row.dateWorked,
        timezoneId: row.timezoneId,
        durationMinutes: row.durationMinutes,
        billedMinutes: row.billedMinutes,
        rateAtEntry: hasMemberPermission(
          memberRole,
          BILLING_MATTER_READ_PERMISSION,
        )
          ? row.rateAtEntry
          : null,
        currency: row.currency,
        approverUserId: row.approverUserId,
        approvedByUserId: row.approvedByUserId,
        approvedAt: row.approvedAt?.toISOString() ?? null,
        returnedByUserId: row.returnedByUserId,
        returnedAt: row.returnedAt?.toISOString() ?? null,
        returnComment: row.returnComment,
        narrative: row.narrative,
        narrativeLanguage: row.narrativeLanguage,
        invoiceNarrative: row.invoiceNarrative,
        billable: row.billable,
        noCharge: row.noCharge,
        status: row.status,
        source: row.source,
        taskCode: row.taskCode,
        activityCode: row.activityCode,
        userName: row.userId ? (userMap.get(row.userId) ?? null) : null,
        timerStartedAt: row.timerStartedAt?.toISOString() ?? null,
        timerStoppedAt: row.timerStoppedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt?.toISOString() ?? null,
      })),
    });
  },
);

export default readTimeEntries;
