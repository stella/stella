import { ok } from "node:assert";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";

import renameResource from "@/api/handlers/skills/resources/rename";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  renameResource,
  "renaming a skill file after a path collision preserves both files and advances the package once",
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
        const sibling = before.files.at(1);
        ok(sibling);
        const rename = (newPath: string) =>
          createTestHandlerContext<
            Parameters<typeof renameResource.handler>[0]
          >({
            ...context,
            body: {
              oldPath: target.path,
              newPath,
              expectedCopyVersion: copy.first,
            },
          });
        const file = { ...target, path: "references/guide.md" };
        await verify({
          read,
          before,
          refused: rename(sibling.path),
          refusal: {
            code: 409,
            response: {
              code: SKILL_RESOURCE_REFUSAL_CODE.pathTaken,
              message: "File already exists",
            },
          },
          retry: () => rename(file.path),
          replay: conflict,
          success: {
            id: resourceId,
            skillId,
            ...file,
            copyVersion: copy.edited,
            moved: [{ id: resourceId, oldPath: target.path, path: file.path }],
            rewrites: undefined,
          },
          after: saved({
            file,
            changes: {
              resource: {
                old: { path: target.path },
                new: { path: file.path },
              },
            },
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
