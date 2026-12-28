import * as v from "valibot";

import setMemberTarget from "@/api/handlers/time-entries/members/daily-target/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { dayOf, timeDays } from "@/api/tests/helpers/time-day-workflow";

testRlsWriteWorkflow(
  setMemberTarget,
  "an administrator sets one colleague's daily target once, a lawyer cannot, and another firm's administrator does not reach that colleague",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { people, request } = actors;
    const { day, draft, targetEvents } = timeDays(actors);
    const colleague = dayOf(await draft("intern"));
    const minutes = 420;
    const input = (by: keyof typeof people) =>
      request(setMemberTarget, {
        by,
        method: "PUT",
        route: "/v1/time-entries/members/:userId/daily-target",
        params: { userId: people.intern.userId },
        body: v.parse(setMemberTarget.config.body, { minutes }),
      });
    const read = async () => ({
      colleague: await day("intern"),
      own: await day("owner"),
      events: [...(await targetEvents())].map(
        ({ userId, action, resourceType }) => ({
          userId,
          action,
          resourceType,
        }),
      ),
    });
    await expectRefusals(setMemberTarget, read, [
      { input: input("lawyer"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: { colleague, own: dayOf(), events: [] },
      refused: input("stranger"),
      refusal: {
        code: 404,
        response: {
          code: "daily_target_member_not_found",
          message: "Member not found in the active organization",
          hint: "Choose a current member of the active organization.",
        },
      },
      retry: () => input("owner"),
      replay: "same-success",
      success: { dailyTargetMinutes: minutes },
      after: {
        colleague: {
          ...colleague,
          dailyTargetMinutes: minutes,
          leftTodayMinutes: 360,
        },
        own: dayOf(),
        events: [
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.TIME_DAILY_TARGET,
          },
        ],
      },
    });
  },
);
