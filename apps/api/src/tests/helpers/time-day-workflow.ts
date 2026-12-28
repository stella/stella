import * as v from "valibot";

import { Temporal } from "@stll/time";

import { timeEntries } from "@/api/db/schema";
import listMyDay from "@/api/handlers/time-entries/me/list";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { type billingActors, shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof billingActors>>;
type Timekeeper = "owner" | "lawyer" | "intern";

/** Yesterday: inside the edit window, past in every time zone a test uses. */
export const WORK_DAY = Temporal.Now.plainDateISO("UTC")
  .subtract({ days: 1 })
  .toString();

/** Timekeepers' days as each of them reads their own. */
export const timeDays = ({
  people,
  request,
  eventsAbout,
  ids,
  testDb,
}: Actors) => {
  const day = async (by: Timekeeper, date = WORK_DAY) => {
    const { items, ...totals } = await shownBy(
      listMyDay,
      v.object({
        items: v.array(
          v.object({
            id: v.string(),
            workspaceId: v.nullable(v.string()),
            activityGroup: v.string(),
            durationMinutes: v.number(),
            narrative: v.string(),
            billable: v.boolean(),
            status: v.string(),
            source: v.string(),
          }),
        ),
        loggedTodayMinutes: v.number(),
        dailyTargetMinutes: v.nullable(v.number()),
        leftTodayMinutes: v.nullable(v.number()),
      }),
      request(listMyDay, {
        by,
        method: "GET",
        route: "/v1/time-entries/me",
        query: { date },
      }),
    );
    return { ...totals, entries: new Set(items) };
  };
  /** A priced draft of the first matter on the working day. */
  const draft = async (
    by: Timekeeper,
    { narrative = "Contract review", durationMinutes = 60 } = {},
  ) => {
    const entry = {
      id: createSafeId<"timeEntry">(),
      workspaceId: ids.wsA1,
      activityGroup: "client" as const,
      durationMinutes,
      narrative,
      billable: true,
      status: "draft" as const,
      source: "manual" as const,
    };
    await testDb.insert(timeEntries).values({
      ...entry,
      organizationId: ids.orgA,
      userId: people[by].userId,
      workItemId: ids.entityA1,
      dateWorked: WORK_DAY,
      timezoneId: "UTC",
      billedMinutes: durationMinutes,
      rateAtEntry: cents(200),
      currency: "USD",
    });
    return entry;
  };
  const entryEvents = async () =>
    await eventsAbout(AUDIT_RESOURCE_TYPE.TIME_ENTRY);
  const targetEvents = async () =>
    await eventsAbout(AUDIT_RESOURCE_TYPE.TIME_DAILY_TARGET);
  return { day, draft, entryEvents, targetEvents };
};

/** A day with these entries and no daily target. */
export const dayOf = <T extends { durationMinutes: number }>(
  ...entries: T[]
) => ({
  entries: new Set(entries),
  loggedTodayMinutes: entries.reduce(
    (total, { durationMinutes }) => total + durationMinutes,
    0,
  ),
  dailyTargetMinutes: null,
  leftTodayMinutes: null,
});
