import { Result } from "better-result";
import { spyOn } from "bun:test";
import * as v from "valibot";

import * as source from "@/api/handlers/catalogue/catalogue-skill-package";
import install from "@/api/handlers/catalogue/install";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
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
  "a catalogue skill is installed once, in use at once, and a repeated install says it is there",
  async (verify, databaseUrl) => {
    await withSkillLibraryWorkflow(
      databaseUrl,
      async ({ context, read, before }) => {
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
        // The answer names the skill by its slug, so the rows are compared
        // without their generated ids.
        const library = async () => {
          const { skills, events } = await read();
          return {
            skills: new Set([...skills].map(({ id: _id, ...skill }) => skill)),
            events: events.map(({ action }) => action),
          };
        };
        const skills = [...before.skills].map(({ id: _id, ...skill }) => skill);
        try {
          await verify({
            read: library,
            before: { skills: new Set(skills), events: [] },
            refused: input("team"),
            refusal: {
              code: 403,
              response: {
                message: "Only admins and owners can install team skills",
              },
            },
            retry: () => input("private"),
            replay: {
              code: 409,
              response: { message: `A skill named "${slug}" already exists` },
            },
            success: { slug },
            after: {
              skills: new Set([...skills, installedNotice("bundled")]),
              events: [AUDIT_ACTION.CREATE],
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
