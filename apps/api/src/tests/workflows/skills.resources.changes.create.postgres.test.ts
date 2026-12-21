import * as v from "valibot";

import apply from "@/api/handlers/skills/resources/changes/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  apply,
  "reviewed changes require a current file preview and save only the reviewed reference",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        skillId,
        target,
        start,
        next,
        conflict,
        read,
        before,
        saved,
      }) => {
        const content = "Check the filing date.\n";
        const file = {
          path: target.path,
          content,
          sizeBytes: Buffer.byteLength(content),
        };
        const input = (preview: Date) =>
          createTestHandlerContext<Parameters<typeof apply.handler>[0]>({
            ...context,
            params: v.parse(apply.config.params, { skillId }),
            body: v.parse(apply.config.body, {
              expectedUpdatedAt: start.toISOString(),
              changes: [
                {
                  path: target.path,
                  to: target.path,
                  content,
                  expectedUpdatedAt: preview.toISOString(),
                },
              ],
            }),
          });
        const edited = saved({
          file,
          changes: {
            package: {
              old: null,
              new: {
                bodyReplaced: false,
                created: [],
                deleted: [],
                updated: [target.path],
              },
            },
          },
        });
        await verify({
          read: async () => {
            const detail = await read();
            return { ...detail, events: new Set(detail.events) };
          },
          before: { ...before, events: new Set() },
          refused: input(new Date(start.getTime() - 1)),
          refusal: conflict,
          retry: () => input(start),
          replay: conflict,
          success: { skillId, updatedAt: next },
          after: {
            ...edited,
            events: new Set([
              ...edited.events,
              {
                userId: context.user.id,
                action: AUDIT_ACTION.UPDATE,
                resourceId: skillId,
                changes: null,
              },
            ]),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
