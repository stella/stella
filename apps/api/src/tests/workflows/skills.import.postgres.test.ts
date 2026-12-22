import * as v from "valibot";

import importSkills from "@/api/handlers/skills/import";
import { SKILL_IMPORT_FAILURE_CODE } from "@/api/handlers/skills/import-urls.logic";
import { hashSkillPackageContent } from "@/api/lib/agent-skills/content-hash";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  installedNotice,
  NOTICE_SKILL,
  NOTICE_SKILL_SOURCE,
  serveSkillSources,
  withSkillLibraryWorkflow,
} from "@/api/tests/helpers/skill-library-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  importSkills,
  "importing several links adds the one that answers and names the one that does not",
  async (verify, databaseUrl) => {
    await withSkillLibraryWorkflow(
      databaseUrl,
      async ({ context, read, before, seededIds, withSkill }) => {
        const found = "https://skills.example.test/notice/SKILL.md";
        const lost = "https://skills.example.test/moved/SKILL.md";
        // Links to the same content count as one, so each has its own.
        const integrityOf = (body: string) => ({
          type: "content-hash",
          value: hashSkillPackageContent({
            ...NOTICE_SKILL,
            body,
            compatibility: null,
            license: null,
            metadata: {},
            resources: [],
            version: null,
          }),
        });
        const input = (scope: "private" | "team") =>
          createTestHandlerContext<Parameters<typeof importSkills.handler>[0]>({
            ...context,
            body: v.parse(importSkills.config.body, {
              scope,
              items: [
                {
                  sourceUrl: lost,
                  integrity: integrityOf("Check the date of service."),
                },
                {
                  sourceUrl: found,
                  integrity: integrityOf(NOTICE_SKILL.body),
                },
              ],
            }),
          });
        const sources = serveSkillSources({ [found]: NOTICE_SKILL_SOURCE });
        try {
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
              idIn: "installed",
              expected: (id) => ({
                failed: [
                  {
                    code: SKILL_IMPORT_FAILURE_CODE.FETCH_FAILED,
                    sourceUrl: lost,
                  },
                ],
                installed: [{ id, skippedFiles: [], sourceUrl: found }],
              }),
            },
            created: (id) => withSkill(id, installedNotice("url")),
          });
        } finally {
          sources.mockRestore();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
