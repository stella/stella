import { eq } from "drizzle-orm";
import * as v from "valibot";

import { organizationSettings } from "@/api/db/schema";
import createInternal from "@/api/handlers/time-entries/internal/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  billingActors,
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
  createInternal,
  "an intern's internal work lands once on their own day, never as billable time, and a locked month refuses it",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { people, request, ids, testDb } = actors;
    const { day, entryEvents } = timeDays(actors);
    await testDb
      .update(organizationSettings)
      .set({ timeLockedThroughMonth: "2024-12-31" })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    const work = {
      durationMinutes: 45,
      narrative: "Training on the new filing rules",
    };
    const input = (
      dateWorked: string,
      granted: { features?: readonly [] } = {},
    ) =>
      request(createInternal, {
        by: "intern",
        ...granted,
        method: "POST",
        route: "/v1/time-entries/internal",
        body: v.parse(createInternal.config.body, {
          ...work,
          dateWorked,
          timezoneId: "UTC",
        }),
      });
    const read = async () => ({
      own: await day("intern"),
      colleague: await day("lawyer"),
      events: await entryEvents(),
    });
    await expectRefusals(createInternal, read, [
      { input: input(WORK_DAY, { features: [] }), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: { own: dayOf(), colleague: dayOf(), events: new Set() },
      refused: input("2024-12-30"),
      refusal: {
        code: 400,
        response: {
          code: "time_period_locked",
          message: "The time period is locked",
          hint: "Ask an organization administrator to move the locked-through month back.",
        },
      },
      retry: () => input(WORK_DAY),
      replay: "stored-response",
      seededIds: [ids.timeEntryA1],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, activityGroup: "internal" }),
      },
      created: (id) => ({
        own: dayOf({
          id,
          workspaceId: null,
          activityGroup: "internal",
          ...work,
          billable: false,
          status: "draft",
          source: "manual",
        }),
        colleague: dayOf(),
        events: new Set([
          {
            userId: people.intern.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
