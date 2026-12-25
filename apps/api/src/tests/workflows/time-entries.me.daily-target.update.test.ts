import * as v from "valibot";

import setOwnTarget from "@/api/handlers/time-entries/me/daily-target/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { billingActors, NOT_FOUND } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { dayOf, timeDays } from "@/api/tests/helpers/time-day-workflow";

testRlsWriteWorkflow(
  setOwnTarget,
  "an intern's own daily target shows what is left of their day, a colleague's day keeps none, and setting it again records nothing new",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { people, request } = actors;
    const { day, draft, targetEvents } = timeDays(actors);
    const own = dayOf(await draft("intern"));
    const minutes = 420;
    const input = (granted: { features?: readonly [] } = {}) =>
      request(setOwnTarget, {
        by: "intern",
        ...granted,
        method: "PUT",
        route: "/v1/time-entries/me/daily-target",
        body: v.parse(setOwnTarget.config.body, { minutes }),
      });
    await verify({
      read: async () => ({
        own: await day("intern"),
        colleague: await day("lawyer"),
        events: [...(await targetEvents())].map(
          ({ userId, action, resourceType }) => ({
            userId,
            action,
            resourceType,
          }),
        ),
      }),
      before: { own, colleague: dayOf(), events: [] },
      refused: input({ features: [] }),
      refusal: NOT_FOUND,
      retry: () => input(),
      replay: "same-success",
      success: { dailyTargetMinutes: minutes },
      after: {
        own: { ...own, dailyTargetMinutes: minutes, leftTodayMinutes: 360 },
        colleague: dayOf(),
        events: [
          {
            userId: people.intern.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.TIME_DAILY_TARGET,
          },
        ],
      },
    });
  },
);
