import { Result } from "better-result";
import { spyOn } from "bun:test";
import * as v from "valibot";

import * as source from "@/api/handlers/catalogue/catalogue-skill-package";
import install from "@/api/handlers/catalogue/install";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  installedNotice,
  NOTICE_SKILL,
  NOTICE_SKILL_SOURCE,
  withSkillLibraryWorkflow,
} from "@/api/tests/helpers/skill-library-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  install,
  "a catalogue skill is installed once, in use at once, and a repeated request gets its first answer",
  async (verify, databaseUrl) => {
    await withSkillLibraryWorkflow(
      databaseUrl,
      async ({ context, read, before, seededIds, withSkill }) => {
        const slug = NOTICE_SKILL.name;
        const input = (scope: "private" | "team") =>
          createTestHandlerContext<Parameters<typeof install.handler>[0]>({
            ...context,
            body: v.parse(install.config.body, { scope, slug }),
          });
        // The publisher's repository is the one boundary replaced.
        const catalogue = spyOn(
          source,
          "resolveCatalogueSkillPackage",
        ).mockImplementation(
          async () =>
            await Promise.resolve(
              source
                .parseInTreeCatalogueSkill({
                  body: NOTICE_SKILL_SOURCE,
                  resourceFiles: [],
                  slug,
                })
                .andThen((parsed) =>
                  Result.ok({ installSlug: slug, package: parsed }),
                ),
            ),
        );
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
            retry: () => input("private"),
            replay: "stored-response",
            seededIds,
            created: (id) => withSkill(id, installedNotice("bundled")),
            createdResponse: {
              idKey: "id",
              expected: (id) => ({ id, slug }),
            },
          });
        } finally {
          catalogue.mockRestore();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
