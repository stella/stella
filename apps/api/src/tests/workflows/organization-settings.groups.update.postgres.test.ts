import * as v from "valibot";

import { ORGANIZATION_GROUP_ERROR } from "@stll/api-contract/organization-groups";

import subject from "@/api/handlers/organization-settings/groups/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withGroupWorkflow } from "@/api/tests/helpers/group-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  subject,
  "a conflicting rename preserves the roster and a corrected rename keeps the description",
  async (verify, databaseUrl) => {
    await withGroupWorkflow(
      databaseUrl,
      async ({
        read,
        before,
        context,
        event,
        actorUserId,
        groupId,
        group,
        other,
      }) => {
        const input = (name: string) =>
          createTestHandlerContext<Parameters<typeof subject.handler>[0]>({
            ...context(actorUserId),
            params: v.parse(subject.config.params, { groupId }),
            body: v.parse(subject.config.body, { name }),
          });
        const after = {
          ...before,
          groups: new Set([
            { ...group, name: "MÉDIA", nameKey: "média" },
            other,
          ]),
          audits: [{ ...event, action: AUDIT_ACTION.UPDATE }],
        };
        await verify({
          read,
          before,
          refused: input(" FINANCE "),
          refusal: {
            code: 409,
            response: {
              code: ORGANIZATION_GROUP_ERROR.nameTaken,
              message:
                "This group name is already in use. Choose another name.",
            },
          },
          retry: input(" MÉDIA "),
          success: { success: true },
          after,
        });
      },
      "joined",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
