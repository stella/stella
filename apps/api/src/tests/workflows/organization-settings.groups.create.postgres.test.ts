import * as v from "valibot";

import { ORGANIZATION_GROUP_ERROR } from "@stll/api-contract/organization-groups";

import subject from "@/api/handlers/organization-settings/groups/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withGroupWorkflow } from "@/api/tests/helpers/group-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  subject,
  "a corrected group name creates one empty group with the returned identity",
  async (verify, databaseUrl) => {
    await withGroupWorkflow(
      databaseUrl,
      async ({ read, before, context, event, actorUserId }) => {
        const input = (name: string) =>
          createTestHandlerContext<Parameters<typeof subject.handler>[0]>({
            ...context(actorUserId),
            body: v.parse(subject.config.body, { name }),
          });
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
          seededIds: Array.from(before.groups, (group) => group.id),
          created: (id) => ({
            ...before,
            groups: new Set([
              ...before.groups,
              { id, name: "MÉDIA", nameKey: "média", description: null },
            ]),
            audits: [{ ...event, groupId: id, action: AUDIT_ACTION.CREATE }],
          }),
        });
      },
      "joined",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
