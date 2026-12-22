import * as v from "valibot";

import subject from "@/api/handlers/organization-settings/groups/members/remove";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withGroupWorkflow } from "@/api/tests/helpers/group-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  subject,
  "removing a group member preserves the same user in another group",
  async (verify, databaseUrl) => {
    await withGroupWorkflow(
      databaseUrl,
      async ({
        read,
        before,
        context,
        event,
        actorUserId,
        target,
        groupId,
        retained,
      }) => {
        const input = (userId: typeof actorUserId) =>
          createTestHandlerContext<Parameters<typeof subject.handler>[0]>({
            ...context(userId),
            params: v.parse(subject.config.params, { groupId, userId: target }),
          });
        const after = {
          ...before,
          roster: new Set(retained),
          audits: [
            {
              ...event,
              action: AUDIT_ACTION.UPDATE,
              userId: target,
              change: "memberRemoved",
            },
          ],
        };
        await verify({
          read,
          before,
          refused: input(target),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input(actorUserId),
          success: { success: true },
          after,
        });
      },
      "joined",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
