import { and, count, eq, inArray, sql } from "drizzle-orm";

import { Temporal } from "@stll/time";

import { USAGE_ACTION_TYPES, usageEvents as events } from "@/api/db/schema";
import type { UsageActionType } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { compareTimestampFilterBound } from "@/api/lib/db/timestamp-filter-bound";
import { readOrganizationTimeZone } from "@/api/lib/organization-time-zone";

type InvoiceActivityScope = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: string;
  months: string[];
};

// Count the drafter's own actions in billable months. Retries and nested
// model calls in a single phase contribute one use, even at zero units.
export const readInvoiceAiActivity = async (
  tx: Transaction,
  {
    organizationId,
    workspaceId,
    userId,
    months: selected,
  }: InvoiceActivityScope,
) => {
  const months = [...new Set(selected)].toSorted();
  const first = months.at(0);
  const last = months.at(-1);
  if (!first || !last) {
    return [];
  }
  const zone = await readOrganizationTimeZone(tx, organizationId);
  const start = (value: string, offset: number) =>
    Temporal.PlainYearMonth.from(value)
      .add({ months: offset })
      .toPlainDate({ day: 1 })
      .toZonedDateTime(zone)
      .toInstant();
  const month = sql<string>`to_char(${events.createdAt} at time zone ${zone}, 'YYYY-MM')`;
  const actions = tx
    .select({
      month: sql<string>`min(${month})`.as("work_month"),
      purpose:
        sql<UsageActionType>`(array_agg(${events.actionType} order by ${events.createdAt}, ${events.id}))[1]`.as(
          "purpose",
        ),
    })
    .from(events)
    .where(
      and(
        eq(events.organizationId, organizationId),
        eq(events.workspaceId, workspaceId),
        eq(events.userId, userId),
        compareTimestampFilterBound(events.createdAt, "gte", {
          type: "usage-window",
          instant: start(first, 0),
        }),
        compareTimestampFilterBound(events.createdAt, "lt", {
          type: "usage-window",
          instant: start(last, 1),
        }),
        inArray(month, months),
      ),
    )
    .groupBy(
      events.actionKind,
      events.logicalPhaseId,
      sql`case when ${events.logicalPhaseId} is null then ${events.id} end`,
    )
    .as("actions");
  const result = await readBounded(
    tx
      .select({ month: actions.month, purpose: actions.purpose, uses: count() })
      .from(actions)
      .groupBy(actions.month, actions.purpose)
      .orderBy(actions.month, actions.purpose),
    months.length * USAGE_ACTION_TYPES.length,
  );
  return result.type === "complete" ? result.rows : [];
};
