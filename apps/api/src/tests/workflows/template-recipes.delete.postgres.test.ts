import { eq } from "drizzle-orm";

import { templateRecipes } from "@/api/db/schema";
import remove from "@/api/handlers/template-recipes/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withDefinitionWorkflow } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { seedMaterializedTemplate } from "@/api/tests/helpers/materialized-template";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "concurrent recipe removals succeed once and preserve copied fields and neighboring recipes",
  async (verify, databaseUrl) => {
    await withDefinitionWorkflow(databaseUrl, async (fixture) => {
      const { db, organizationId, actorUserId, context, events } = fixture;
      const { template, readTemplate } =
        await seedMaterializedTemplate(fixture);
      const target = {
        id: createSafeId<"templateRecipe">(),
        name: "Party",
        definition: { fields: template.manifest.fields },
      };
      const sibling = {
        id: createSafeId<"templateRecipe">(),
        name: "Address",
        definition: { fields: [{ path: "party.address" }] },
      };
      await db.insert(templateRecipes).values(
        [target, sibling].map((row) => ({
          ...row,
          organizationId,
          createdBy: actorUserId,
        })),
      );
      const input = (
        role: "intern" | "owner",
        compete?: () => Promise<unknown>,
      ) =>
        createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
          ...context(role, compete),
          params: { recipeId: target.id },
        });
      const read = async () => ({
        audits: await events(),
        recipes: new Set(
          await db
            .select({
              id: templateRecipes.id,
              name: templateRecipes.name,
              definition: templateRecipes.definition,
            })
            .from(templateRecipes)
            .where(eq(templateRecipes.organizationId, organizationId)),
        ),
        templates: await readTemplate(),
      });
      const before = {
        audits: [],
        recipes: new Set([target, sibling]),
        templates: [template],
      };
      await verify({
        read,
        before,
        refused: input("intern"),
        refusal: {
          code: 403,
          response: { code: "forbidden", message: "Forbidden" },
        },
        retry: input("owner", async () => await remove.handler(input("owner"))),
        success: {},
        after: {
          ...before,
          recipes: new Set([sibling]),
          audits: [
            {
              userId: actorUserId,
              action: AUDIT_ACTION.DELETE,
              resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
              resourceId: target.id,
            },
          ],
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
