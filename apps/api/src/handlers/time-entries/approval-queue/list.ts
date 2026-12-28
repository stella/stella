import { Result } from "better-result";
import { and, asc, eq, gt, or } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { numberFromString } from "@stll/api-contract/http-input";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { parsePlainDate } from "@stll/time";

import { timeEntries, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import {
  type ApprovalQueueScope,
  approvalQueueScope,
  countApprovalQueue,
} from "@/api/lib/billing/approval-queue";
import { timeEntryPageMoneyResponse } from "@/api/lib/billing/response-schemas";
import {
  selectTimekeeperNames,
  timekeeperIdsOf,
} from "@/api/lib/billing/timekeeper-names";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  paginationLimitSchema,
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
import { validateOrgUserId } from "@/api/lib/validated-org-user-id";

const queueColumns = {
  id: timeEntries.id,
  activityGroup: timeEntries.activityGroup,
  workspaceId: timeEntries.workspaceId,
  userId: timeEntries.userId,
  dateWorked: timeEntries.dateWorked,
  timezoneId: timeEntries.timezoneId,
  durationMinutes: timeEntries.durationMinutes,
  billedMinutes: timeEntries.billedMinutes,
  narrative: timeEntries.narrative,
  billable: timeEntries.billable,
  noCharge: timeEntries.noCharge,
  rateAtEntry: timeEntries.rateAtEntry,
  currency: timeEntries.currency,
  status: timeEntries.status,
  approverUserId: timeEntries.approverUserId,
  approvedByUserId: timeEntries.approvedByUserId,
  approvedAt: timeEntries.approvedAt,
  returnedAt: timeEntries.returnedAt,
  returnedByUserId: timeEntries.returnedByUserId,
  returnComment: timeEntries.returnComment,
  updatedAt: timeEntries.updatedAt,
};
// The queue omits source bookkeeping and timer internals.
const QUEUE_OMITTED_COLUMNS = [
  // Import provenance is reserved for the time-entry import contract.
  "externalSource",
  "externalId",
  "externalChangeKey",
  "importedAt",
  "organizationId",
  "workItemId",
  "narrativeLanguage",
  "invoiceNarrative",
  "source",
  "taskCode",
  "activityCode",
  "invoiceId",
  "invoiceAttachment",
  "splitGroupId",
  "timerStartedAt",
  "timerStoppedAt",
  "createdAt",
] as const satisfies readonly (keyof typeof timeEntries.$inferSelect)[];
type MissingQueueColumn = UnprojectedColumns<
  typeof timeEntries.$inferSelect,
  typeof queueColumns,
  (typeof QUEUE_OMITTED_COLUMNS)[number]
>;
type ExtraQueueColumn = UnbackedProjectionKeys<
  typeof timeEntries.$inferSelect,
  typeof queueColumns,
  (typeof QUEUE_OMITTED_COLUMNS)[number]
>;
true satisfies MissingQueueColumn extends never ? true : never;
true satisfies ExtraQueueColumn extends never ? true : never;

type QueuePageOptions = {
  scope: ApprovalQueueScope;
  organizationId: SafeId<"organization">;
  cursor: { dateWorked: string; id: SafeId<"timeEntry"> } | null;
  limit: number;
};

const readQueuePage = async (
  tx: Transaction,
  { scope, organizationId, cursor, limit }: QueuePageOptions,
) => {
  const liveMatter = and(
    eq(timeEntries.workspaceId, workspaces.id),
    eq(workspaces.organizationId, organizationId),
  );
  const rows = await tx
    .select({ ...queueColumns, matterName: workspaces.name })
    .from(timeEntries)
    .leftJoin(workspaces, liveMatter)
    .where(
      and(
        scope,
        cursor
          ? or(
              gt(timeEntries.dateWorked, cursor.dateWorked),
              and(
                eq(timeEntries.dateWorked, cursor.dateWorked),
                gt(timeEntries.id, cursor.id),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(asc(timeEntries.dateWorked), asc(timeEntries.id))
    .limit(limit + 1);
  const pendingCount = await countApprovalQueue(tx, { scope, organizationId });
  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: ({ dateWorked, id }) =>
      encodePaginationCursor([dateWorked, id]),
  });
  const userIds = timekeeperIdsOf(page.items);
  const names =
    userIds.size > 0
      ? await selectTimekeeperNames(tx, { organizationId, userIds })
      : [];
  const nameById = new Map(names.map(({ id, name }) => [id, name]));
  return {
    ...page,
    pendingCount,
    items: page.items.map(
      ({ approvedAt, returnedAt, updatedAt, ...entry }) => ({
        ...entry,
        timekeeperName:
          entry.userId === null ? null : (nameById.get(entry.userId) ?? null),
        approvedAt: approvedAt?.toISOString() ?? null,
        returnedAt: returnedAt?.toISOString() ?? null,
        updatedAt: updatedAt?.toISOString() ?? null,
      }),
    ),
  };
};

const listApprovalQueue = createSafeRootHandler(
  {
    effect: "unverified",
    moneyResponse: timeEntryPageMoneyResponse,
    contract: "patch",
    description:
      "List submitted time entries awaiting the signed-in user's approval, including internal work and accessible client matters; drafts a timekeeper has not submitted never appear. Owners/admins also see entries without an approver who can decide them. Optionally filter work dates (from/to, YYYY-MM-DD), timekeeper (member), and matter. Each item carries the timekeeper's and matter's names, logged durationMinutes separately from adjusted billedMinutes, the rate, the last return comment, and the updatedAt to send back in expectedVersions. pendingCount counts the matching entries up to 1000. Follow nextCursor for the next bounded page.",
    permissions: { timeEntry: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "billing_admin",
      consumesServices: false,
    },
    access: "read",
    query: v.object({
      from: v.optional(apiDateSchema),
      to: v.optional(apiDateSchema),
      member: v.optional(userIdSchema),
      matter: v.optional(resourceIdSchema("workspace")),
      cursor: v.optional(paginationCursorSchema()),
      limit: v.optional(
        numberFromString(paginationLimitSchema(LIMITS.timeEntriesPageSizeMax)),
      ),
    }),
  },
  async function* ({ query, safeDb, user, memberRole, session }) {
    if (
      (query.from && !parsePlainDate(query.from)) ||
      (query.to && !parsePlainDate(query.to)) ||
      (query.from && query.to && query.from > query.to)
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_date_range",
          message: "Use valid dates with from no later than to",
          hint: "Supply dates in YYYY-MM-DD format.",
        }),
      );
    }
    const parts = query.cursor ? decodePaginationCursor(query.cursor) : null;
    const cursorDate = parts?.at(0);
    const cursorId = parts?.at(1);
    if (
      query.cursor &&
      (!isDateOnlyPaginationCursorPart(cursorDate) ||
        !isUuidPaginationCursorPart(cursorId))
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_cursor",
          message: "Invalid approval queue cursor",
          hint: "Restart the list without a cursor.",
        }),
      );
    }
    const cursor =
      isDateOnlyPaginationCursorPart(cursorDate) &&
      isUuidPaginationCursorPart(cursorId)
        ? { dateWorked: cursorDate, id: brandPersistedTimeEntryId(cursorId) }
        : null;
    const memberId = query.member ? brandPersistedUserId(query.member) : null;
    const validatedMember = memberId
      ? yield* Result.await(
          safeDb(
            async (tx) =>
              await validateOrgUserId(
                tx,
                memberId,
                session.activeOrganizationId,
              ),
          ),
        )
      : null;
    if (memberId && !validatedMember) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Member not found",
          hint: "Use a member of the active organization.",
        }),
      );
    }
    const limit = normalizeTenantPageLimit(
      query.limit ?? LIMITS.timeEntriesPageSizeDefault,
    );
    const queue = yield* Result.await(
      safeDb(
        async (tx) =>
          await readQueuePage(tx, {
            scope: approvalQueueScope({
              organizationId: session.activeOrganizationId,
              userId: user.id,
              memberRole,
              from: query.from,
              to: query.to,
              member: validatedMember,
              matter: query.matter,
            }),
            organizationId: session.activeOrganizationId,
            cursor,
            limit,
          }),
      ),
    );
    return Result.ok({
      ...queue,
      items: queue.items.map((item) => ({
        ...item,
        rateAtEntry: hasMemberPermission(
          memberRole,
          BILLING_MATTER_READ_PERMISSION,
        )
          ? item.rateAtEntry
          : null,
      })),
    });
  },
);
export default listApprovalQueue;
