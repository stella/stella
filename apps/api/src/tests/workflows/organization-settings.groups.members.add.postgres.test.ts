import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import subject from "@/api/handlers/organization-settings/groups/members/add";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withGroupWorkflow } from "@/api/tests/helpers/group-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  subject,
  "adding a member preserves both existing memberships and records one change across retries",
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
        joined,
      }) => {
        const input = (userId: typeof actorUserId) =>
          createTestHandlerContext<Parameters<typeof subject.handler>[0]>({
            ...context(userId),
            params: v.parse(subject.config.params, { groupId, userId: target }),
          });
        const after = {
          ...before,
          roster: new Set(joined),
          audits: [
            {
              ...event,
              action: AUDIT_ACTION.UPDATE,
              userId: target,
              change: "memberAdded",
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
        deepStrictEqual(await subject.handler(input(actorUserId)), {
          success: true,
        });
        deepStrictEqual(await read(), after);
      },
      "absent",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
