import { count, countDistinct, sql } from "drizzle-orm";

import { Temporal } from "@stll/time";

import { USAGE_ACTION_TYPES, usageEvents, workspaces } from "@/api/db/schema";
import type { UsageActionType } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { LIMITS } from "@/api/lib/limits";
import {
  MIN_CONTRIBUTORS,
  visibleActivity,
} from "@/api/lib/usage/visible-activity";
import type { ActivityReader } from "@/api/lib/usage/visible-activity";

export const monthlyActivityQuery = (
  tx: Transaction,
  reader: ActivityReader,
) => {
  const events = usageEvents;
  const { audience } = reader;
  const scope = visibleActivity(reader);
  const oneMatter = sql`count(${workspaces.id}) = count(*)
        and min(${workspaces.id}::text) = max(${workspaces.id}::text)`;
  const actions = tx
    .select({
      contributor: events.userId,
      // Never pick a matter for a phase spanning multiple work contexts.
      matter: sql<string | null>`case when ${oneMatter}
        then min(${workspaces.id}::text) end`.as("matter_id"),
      name: sql<string | null>`case when ${oneMatter}
        then min(${workspaces.name}) end`.as("matter_name"),
      purpose:
        sql<UsageActionType | null>`(array_agg(${events.actionType} order by ${events.createdAt}, ${events.id}))[1]`.as(
          "purpose",
        ),
    })
    .from(events)
    .innerJoin(workspaces, scope.matter)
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
      contributors: countDistinct(actions.contributor),
    })
    .from(actions)
    .groupBy(
      sql`grouping sets ((${actions.purpose}), (), (${actions.matter}, ${actions.name}))`,
    )
    .orderBy(
      byMatter,
      actions.purpose,
      audience.type === "organization"
        ? sql`${countDistinct(actions.contributor)} >= ${MIN_CONTRIBUTORS}`
        : sql`false::boolean`,
      actions.name,
      actions.matter,
    )
    .limit(USAGE_ACTION_TYPES.length + 2 + LIMITS.matterActivityPageSizeMax);
};

export const readMonthlyActivity = async (
  tx: Transaction,
  reader: ActivityReader,
) => {
  const { audience } = reader;
  const rows = await monthlyActivityQuery(tx, reader);
  const total = rows.find((row) => !row.byMatter && row.purpose === null);
  if (
    !total ||
    (audience.type === "organization" && total.contributors < MIN_CONTRIBUTORS)
  ) {
    return { type: "withheld" } as const;
  }
  const purposes = rows.flatMap(({ purpose, uses, contributors }) =>
    purpose === null ? [] : [{ purpose, uses, contributors }],
  );
  // A single omitted category could be reconstructed by subtracting the rest.
  const combine =
    audience.type === "organization" &&
    purposes.some((row) => row.contributors < MIN_CONTRIBUTORS);
  const matters = rows.filter((row) => row.byMatter);
  // Inspect the smallest cohort first, including mixed phases, before
  // releasing any count that could be subtracted from the monthly total.
  const showMatters =
    audience.type === "self" ||
    (Temporal.PlainYearMonth.compare(
      reader.month,
      reader.today.toPlainYearMonth(),
    ) < 0 &&
      matters.every((row) => row.contributors >= MIN_CONTRIBUTORS));
  const named = showMatters
    ? matters.flatMap(({ name, uses }) =>
        name === null ? [] : [{ name, uses }],
      )
    : [];
  const page = named.slice(0, LIMITS.matterActivityPageSizeMax);
  const summary = {
    type: "activity",
    scope: "visible_matters",
    moreMatters: named.length > page.length,
    uses: total.uses,
    purposes: combine
      ? []
      : purposes.map(({ purpose, uses }) => ({ purpose, uses })),
  } as const;
  if (audience.type === "self") {
    return {
      ...summary,
      audience: "self",
      matters: page.map(({ name }) => ({ name })),
    } as const;
  }
  return {
    ...summary,
    audience: "organization",
    contributors: total.contributors,
    matters: page,
  } as const;
};
