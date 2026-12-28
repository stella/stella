import { deepStrictEqual } from "node:assert";

import updateResource from "@/api/handlers/skills/resources/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateResource,
  "saving a file refreshes skill detail once and preserves the instruction revision across a stale retry and an unchanged save",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        skillId,
        resourceId,
        target,
        copy,
        conflict,
        read,
        before,
        saved,
      }) => {
        // Different text with the same UTF-8 byte count as the original.
        const content = "Důkaz č. 1";
        const file = {
          path: target.path,
          content,
          sizeBytes: Buffer.byteLength(content),
        };
        const edit = (base: string) =>
          createTestHandlerContext<
            Parameters<typeof updateResource.handler>[0]
          >({
            ...context,
            body: {
              path: file.path,
              content,
              expectedCopyVersion: base,
            },
          });
        const success = {
          id: resourceId,
          skillId,
          ...file,
          copyVersion: copy.edited,
        };
        const after = saved({
          file,
          changes: {
            resource: {
              old: { path: target.path, sizeBytes: target.sizeBytes },
              new: { path: file.path, sizeBytes: file.sizeBytes },
            },
          },
        });
        await verify({
          read,
          before,
          refused: edit(copy.unread),
          refusal: conflict,
          retry: () => edit(copy.first),
          replay: conflict,
          success,
          after,
        });
        deepStrictEqual(
          await updateResource.handler(edit(copy.edited)),
          success,
        );
        deepStrictEqual(await read(), after);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
