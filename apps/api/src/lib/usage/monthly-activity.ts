import { count, countDistinct, sql } from "drizzle-orm";

import { USAGE_ACTION_TYPES, usageEvents, workspaces } from "@/api/db/schema";
import type { UsageActionType } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { readLeading } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import {
  isOpenFirmMonth,
  isProtected,
  MIN_CONTRIBUTORS,
  visibleActivity,
} from "@/api/lib/usage/visible-activity";
import type { ActivityReader } from "@/api/lib/usage/visible-activity";

// Headline, every purpose and one matter beyond the page.
const SUMMARY_LIMIT =
  USAGE_ACTION_TYPES.length + 2 + LIMITS.matterActivityPageSizeMax;

export const monthlyActivityQuery = (
  tx: Transaction,
  reader: ActivityReader,
  limit = SUMMARY_LIMIT,
) => {
  const events = usageEvents;
  const scope = visibleActivity(reader);
  const oneMatter = sql`count(${events.workspaceId}) = count(*)
        and min(${events.workspaceId}::text) = max(${events.workspaceId}::text)`;
  const actions = tx
    .select({
      contributor: events.userId,
      // Never pick a matter for a phase spanning multiple work contexts.
      matter: sql<string | null>`case
        when count(${events.workspaceId}) = 0 and bool_and(${events.formerMatterUse}) then 'deleted'
        when ${oneMatter}
        then min(${events.workspaceId}::text) end`.as("matter_id"),
      name: sql<string | null>`case when ${oneMatter}
        then min(${workspaces.name}) end`.as("matter_name"),
      purpose:
        sql<UsageActionType | null>`(array_agg(${events.actionType} order by ${events.createdAt}, ${events.id}))[1]`.as(
          "purpose",
        ),
    })
    .from(events)
    .leftJoin(workspaces, scope.matter)
    .where(scope.where)
    .groupBy(
      events.userId,
      events.actionKind,
      events.logicalPhaseId,
      sql`case when ${events.logicalPhaseId} is null then ${events.id} end`,
    )
    .as("actions");

  const byMatter = sql<boolean>`grouping(${actions.matter}) = 0`;
  return tx
    .select({
      byMatter,
      name: actions.name,
      purpose: actions.purpose,
      uses: count(),
      // Roll up all unnamed matters before the page limit. Keep the
      // threshold per underlying matter even for this one combined row.
      otherUses:
        sql<number>`sum(case when grouping(${actions.name}) = 0 and ${actions.name} is null
         then count(*) else 0 end) over ()`.mapWith(Number),
      singleMatterUses: count(actions.matter),
      contributors: countDistinct(actions.contributor),
      // Include matter/purpose intersections in the minimum before limiting
      // the result. Those rows are never part of the public breakdown.
      smallest:
        sql<number>`min(count(distinct ${actions.contributor})) over ()`.mapWith(
          Number,
        ),
    })
    .from(actions)
    .groupBy(
      sql`grouping sets ((${actions.purpose}), (), (${actions.matter}, ${actions.name}), (${actions.matter}, ${actions.purpose}))`,
    )
    .orderBy(
      byMatter,
      sql`${actions.purpose} asc nulls first`,
      isProtected(reader)
        ? sql`${countDistinct(actions.contributor)} >= ${MIN_CONTRIBUTORS}`
        : sql`false::boolean`,
      sql`${actions.name} asc nulls last`,
      actions.matter,
    )
    .limit(limit);
};

export const readMonthlyActivity = async (
  tx: Transaction,
  reader: ActivityReader,
) => {
  const { audience } = reader;
  if (isOpenFirmMonth(reader)) {
    return { type: "withheld" } as const;
  }
  const rows = await readLeading(
    (limit) => monthlyActivityQuery(tx, reader, limit),
    SUMMARY_LIMIT,
  );
  const total = rows.find((row) => !row.byMatter && row.purpose === null);
  if (
    !total ||
    (isProtected(reader) &&
      (total.contributors < MIN_CONTRIBUTORS ||
        total.singleMatterUses !== total.uses))
  ) {
    return { type: "withheld" } as const;
  }
  const purposes = rows.flatMap(({ byMatter, purpose, uses }) =>
    byMatter || purpose === null ? [] : [{ purpose, uses }],
  );
  // A single omitted category could be reconstructed by subtracting the rest.
  const combine = isProtected(reader) && total.smallest < MIN_CONTRIBUTORS;
  const matters = rows.filter((row) => row.byMatter && row.purpose === null);
  // Inspect the smallest cohort first before
  // releasing any count that could be subtracted from the monthly total.
  if (
    isProtected(reader) &&
    matters.some((row) => row.contributors < MIN_CONTRIBUTORS)
  ) {
    return { type: "withheld" } as const;
  }
  const named = matters.flatMap(({ name, uses }) =>
    name === null ? [] : [{ name, uses }],
  );
  const page = named.slice(0, LIMITS.matterActivityPageSizeMax);
  const summary = {
    type: "activity",
    moreMatters: named.length > page.length,
    uses: total.uses,
    purposes: combine ? [] : purposes,
  } as const;
  if (audience.type === "self") {
    return {
      ...summary,
      scope: "visible_matters",
      audience: "self",
      matters: page.map(({ name }) => ({ name })),
    } as const;
  }
  return {
    ...summary,
    scope: "shared_matters",
    audience: "organization",
    contributors: total.contributors,
    matters: page,
    ...(total.otherUses > 0 ? { otherUses: total.otherUses } : {}),
  } as const;
};
