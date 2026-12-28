import { and, desc, eq, inArray, sql } from "drizzle-orm";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";

import { auditLogs, usageEvents } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readCapped } from "@/api/lib/db/read-bounded";

const WINDOW_MS = 5 * 60_000;
const ROW_LIMIT = 5000;
const REVIEW_AT = [
  ["inlineEntities", 20],
  ["downloadedEntities", 10],
  ["zipGrants", 1],
  ["usageEvents", 50],
  ["usageUnits", 1000],
] as const;

const emptyActivity = () => ({
  inline: new Set<string>(),
  downloads: new Set<string>(),
  zipGrants: 0,
  usageEvents: 0,
  usageUnits: 0,
});

export const readAccountActivity = async (
  tx: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
  until: Date,
) => {
  const start = new Date(until.getTime() - WINDOW_MS).toISOString();
  const end = until.toISOString();
  const grants = await readCapped(
    tx
      .select({
        userId: auditLogs.userId,
        entity: auditLogs.resourceId,
        action: auditLogs.action,
        zip: sql<boolean>`coalesce(${auditLogs.metadata}->>'archiveType' = 'zip', false)`,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          sql`${auditLogs.createdAt} >= ${start}::timestamptz and ${auditLogs.createdAt} < ${end}::timestamptz`,
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY),
          eq(auditLogs.performerType, "user"),
          sql`(${auditLogs.performerId} is null or ${auditLogs.performerId} = ${auditLogs.userId})`,
          inArray(auditLogs.action, [
            AUDIT_ACTION.ACCESS,
            AUDIT_ACTION.DOWNLOAD,
          ]),
          sql`(${auditLogs.action} = ${AUDIT_ACTION.DOWNLOAD} or ${auditLogs.metadata}->>'disposition' = 'inline')`,
        ),
      )
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id)),
    ROW_LIMIT,
  );
  const usage = await readCapped(
    tx
      .select({ userId: usageEvents.userId, units: usageEvents.unitsConsumed })
      .from(usageEvents)
      .where(
        and(
          eq(usageEvents.organizationId, organizationId),
          sql`${usageEvents.createdAt} >= ${start}::timestamptz and ${usageEvents.createdAt} < ${end}::timestamptz`,
        ),
      )
      .orderBy(desc(usageEvents.createdAt), desc(usageEvents.id)),
    ROW_LIMIT,
  );

  const accounts = new Map<string, ReturnType<typeof emptyActivity>>();
  const activityFor = (id: string) => {
    const current = accounts.get(id);
    if (current) {
      return current;
    }
    const activity = emptyActivity();
    accounts.set(id, activity);
    return activity;
  };
  for (const grant of grants.type === "complete" ? grants.rows : grants.shown) {
    const activity = activityFor(grant.userId);
    if (grant.action === AUDIT_ACTION.ACCESS) {
      activity.inline.add(grant.entity);
    } else if (grant.zip) {
      activity.zipGrants++;
    } else {
      activity.downloads.add(grant.entity);
    }
  }
  for (const event of usage.type === "complete" ? usage.rows : usage.shown) {
    const activity = activityFor(event.userId);
    activity.usageEvents++;
    activity.usageUnits += event.units;
  }
  const reviews = [];
  for (const [userId, activity] of accounts) {
    const counts = {
      inlineEntities: activity.inline.size,
      downloadedEntities: activity.downloads.size,
      zipGrants: activity.zipGrants,
      usageEvents: activity.usageEvents,
      usageUnits: activity.usageUnits,
    } satisfies Record<(typeof REVIEW_AT)[number][0], number>;
    const reasons = REVIEW_AT.filter(
      ([key, threshold]) => counts[key] >= threshold,
    ).map(([key]) => key);
    if (reasons.length) {
      reviews.push({ userId, counts, reasons });
    }
  }
  return {
    start,
    end,
    grantsTruncated: grants.type === "partial",
    usageTruncated: usage.type === "partial",
    reviews,
  };
};
