import { eq } from "drizzle-orm";
import * as v from "valibot";

import { organizationSettings, timeEntries } from "@/api/db/schema";
import submitDay from "@/api/handlers/time-entries/me/submissions/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  billingActors,
  expectNoChange,
  expectRefusals,
  NOT_FOUND,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  dayOf,
  timeDays,
  WORK_DAY,
} from "@/api/tests/helpers/time-day-workflow";

testRlsWriteWorkflow(
  submitDay,
  "an intern hands in their own day for approval, the entry without a description stays a draft with its reason, and neither the day before nor a colleague's day is handed in",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { people, request, ids, testDb } = actors;
    const { day, draft, entryEvents } = timeDays(actors);
    await testDb
      .update(organizationSettings)
      .set({ timeNarrativeRequired: true })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    const ready = await draft("intern");
    const blank = await draft("intern", { narrative: " " });
    const earlier = await draft("intern");
    const dayBefore = Temporal.PlainDate.from(WORK_DAY)
      .subtract({ days: 1 })
      .toString();
    await testDb
      .update(timeEntries)
      .set({ dateWorked: dayBefore })
      .where(eq(timeEntries.id, earlier.id));
    const colleague = dayOf(await draft("lawyer"));
    const input = (
      endDate = WORK_DAY,
      granted: { features?: readonly [] } = {},
    ) =>
      request(submitDay, {
        by: "intern",
        ...granted,
        method: "POST",
        route: "/v1/time-entries/me/submissions",
        // Asking to approve does not make an intern an approver.
        body: v.parse(submitDay.config.body, {
          startDate: WORK_DAY,
          endDate,
          approve: true,
        }),
      });
    const read = async () => ({
      own: await day("intern"),
      ownDayBefore: await day("intern", dayBefore),
      colleague: await day("lawyer"),
      events: await entryEvents(),
    });
    const kept = {
      id: blank.id,
      status: "refused",
      reason: "narrative_required",
    };
    await expectRefusals(submitDay, read, [
      {
        input: input(WORK_DAY, { features: [] }),
        refusal: NOT_FOUND,
      },
    ]);
    await verify({
      read,
      before: {
        own: dayOf(ready, blank),
        ownDayBefore: dayOf(earlier),
        colleague,
        events: new Set(),
      },
      refused: input("2020-01-01"),
      refusal: {
        code: 400,
        response: {
          code: "invalid_date_range",
          message: "Submit 1 to 7 work dates at a time",
          hint: "Pass an endDate on or after startDate and at most six days later.",
        },
      },
      retry: input(),
      success: { results: [{ id: ready.id, status: "submitted" }, kept] },
      after: {
        own: dayOf<Omit<typeof ready, "status"> & { status: string }>(
          { ...ready, status: "submitted" },
          blank,
        ),
        ownDayBefore: dayOf(earlier),
        colleague,
        events: new Set([
          {
            userId: people.intern.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
            resourceId: ready.id,
          },
        ]),
      },
    });
    await expectNoChange(submitDay, read, {
      input: input(),
      value: { results: [kept] },
    });
  },
);
