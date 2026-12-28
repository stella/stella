import { and, eq, inArray, ne } from "drizzle-orm";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { Temporal } from "@stll/time";

import { usageEvents, workspaces } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { compareTimestampFilterBound } from "@/api/lib/db/timestamp-filter-bound";

export type ActivityReader = {
  zone: string;
  today: Temporal.PlainDate;
  organizationId: SafeId<"organization">;
  activeWorkspaceIds: readonly SafeId<"workspace">[];
  month: Temporal.PlainYearMonth;
  audience: { type: "self"; userId: string } | { type: "organization" };
};

export const MIN_CONTRIBUTORS = 5;

export const isOpenFirmMonth = (reader: ActivityReader) =>
  reader.audience.type === "organization" &&
  Temporal.PlainYearMonth.compare(
    reader.month,
    reader.today.toPlainYearMonth(),
  ) >= 0;

/** Apply the matter boundary before counting, including in the headline total. */
export const visibleActivity = ({
  organizationId,
  activeWorkspaceIds,
  month,
  today,
  zone,
  audience,
}: ActivityReader) => {
  const events = usageEvents;
  const startOfMonth = (period: Temporal.PlainYearMonth) =>
    period.toPlainDate({ day: 1 }).toZonedDateTime(zone).toInstant();
  const next = startOfMonth(month.add({ months: 1 }));
  const cutoff = today.toZonedDateTime(zone).toInstant();
  return {
    matter: and(
      eq(workspaces.organizationId, organizationId),
      eq(workspaces.id, events.workspaceId),
      ne(workspaces.status, WORKSPACE_STATUS.deleting),
      // Use the common firm scope even for administrators with extra grants.
      audience.type === "organization"
        ? eq(workspaces.visibility, "all_members")
        : undefined,
    ),

    where: and(
      eq(events.organizationId, organizationId),
      audience.type === "self" ? eq(events.userId, audience.userId) : undefined,
      // Deleting a matter clears its reference. Unlinked calls cannot
      // safely be distinguished from calls on a former private matter.
      inArray(workspaces.id, [...activeWorkspaceIds]),
      compareTimestampFilterBound(events.createdAt, "gte", {
        type: "usage-window",
        instant: startOfMonth(month),
      }),
      compareTimestampFilterBound(events.createdAt, "lt", {
        type: "usage-window",
        instant: Temporal.Instant.compare(next, cutoff) < 0 ? next : cutoff,
      }),
    ),
  };
};
