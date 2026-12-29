import { and, eq, inArray, isNotNull, ne, or } from "drizzle-orm";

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
  audience:
    | { type: "self"; userId: string }
    | { type: "organization"; protectIndividuals: boolean };
};

export const MIN_CONTRIBUTORS = 5;

export const isProtected = ({ audience }: ActivityReader) =>
  audience.type === "organization" && audience.protectIndividuals;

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
  zone: organizationZone,
  audience,
}: ActivityReader) => {
  const zone =
    audience.type === "organization" && audience.protectIndividuals
      ? "UTC"
      : organizationZone;
  const events = usageEvents;
  const startOfMonth = (period: Temporal.PlainYearMonth) =>
    period.toPlainDate({ day: 1 }).toZonedDateTime(zone).toInstant();
  const next = startOfMonth(month.add({ months: 1 }));
  const endDay = audience.type === "self" ? today.add({ days: 1 }) : today;
  const cutoff = endDay.toZonedDateTime(zone).toInstant();
  return {
    matter: and(
      eq(workspaces.organizationId, organizationId),
      eq(workspaces.id, events.workspaceId),
      ne(workspaces.status, WORKSPACE_STATUS.deleting),
      inArray(workspaces.id, [...activeWorkspaceIds]),
    ),

    where: and(
      eq(events.organizationId, organizationId),
      // A firm counts linked work even when the matter itself is not visible.
      // Only a successful authorized join can supply a name. Personal reads
      // still require a visible matter as well as the caller's own user id.
      or(isNotNull(events.workspaceId), isNotNull(events.formerMatterGroup)),
      audience.type === "self"
        ? and(eq(events.userId, audience.userId), isNotNull(workspaces.id))
        : undefined,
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
