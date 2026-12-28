import * as v from "valibot";

import { BLUEPRINTS } from "@stll/skills";

import fromBlueprint from "@/api/handlers/skills/from-blueprint/create";
import { NEW_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillLibraryWorkflow } from "@/api/tests/helpers/skill-library-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  fromBlueprint,
  "a skill started from a blueprint, also when it is sent twice, is one skill, its author's alone and stays off until they publish it",
  async (verify, databaseUrl) => {
    await withSkillLibraryWorkflow(
      databaseUrl,
      async ({ context, read, before, seededIds, withSkill }) => {
        const [blueprint] = BLUEPRINTS;
        const [, frontmatter = "", ...body] = blueprint.source.split("---\n");
        const input = (scope: "private" | "team") =>
          createTestHandlerContext<Parameters<typeof fromBlueprint.handler>[0]>(
            {
              ...context,
              request: new Request("https://example.test/v1/skills", {
                method: "POST",
              }),
              body: v.parse(fromBlueprint.config.body, {
                blueprintId: blueprint.id,
                scope,
              }),
            },
          );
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
          created: (id) =>
            withSkill(id, {
              body: body.join("---\n").trim(),
              name: /^name: (\S+)$/mu.exec(frontmatter)?.at(1) ?? "",
              origin: "authored",
              scope: "private",
              ...NEW_SKILL_USE,
            }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
