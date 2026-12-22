import * as v from "valibot";

import upload from "@/api/handlers/skills/upload";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  installedNotice,
  NOTICE_SKILL,
  NOTICE_SKILL_SOURCE,
  withSkillLibraryWorkflow,
} from "@/api/tests/helpers/skill-library-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  upload,
  "a member refused a team upload adds the same package to their own skills, in use at once",
  async (verify, databaseUrl) => {
    await withSkillLibraryWorkflow(
      databaseUrl,
      async ({ context, read, before, seededIds, withSkill }) => {
        const input = (scope: "private" | "team") =>
          createTestHandlerContext<Parameters<typeof upload.handler>[0]>({
            ...context,
            body: v.parse(upload.config.body, {
              file: new File([NOTICE_SKILL_SOURCE], "SKILL.md", {
                type: "text/markdown",
              }),
              scope,
            }),
          });
        await verify({
          read,
          before,
          refused: input("team"),
          refusal: {
            code: 403,
            response: {
              message: "Only admins and owners can install team skills",
            },
          },
          retry: input("private"),
          seededIds,
          createdResponse: {
            idKey: "id",
            expected: (id) => ({
              id,
              name: NOTICE_SKILL.name,
              skippedFiles: [],
            }),
          },
          created: (id) => withSkill(id, installedNotice("upload")),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
