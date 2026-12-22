import * as v from "valibot";

import subject from "@/api/handlers/organization-settings/groups/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withGroupWorkflow } from "@/api/tests/helpers/group-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  subject,
  "deleting a group removes its roster while retaining organization members and their other groups",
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
        other,
        retained,
      }) => {
        const input = (userId: typeof actorUserId) =>
          createTestHandlerContext<Parameters<typeof subject.handler>[0]>({
            ...context(userId),
            params: v.parse(subject.config.params, { groupId }),
          });
        const after = {
          ...before,
          groups: new Set([other]),
          roster: new Set(retained.filter((row) => row.groupId === other.id)),
          audits: [{ ...event, action: AUDIT_ACTION.DELETE }],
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
