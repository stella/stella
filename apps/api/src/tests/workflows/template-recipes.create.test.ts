import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { templateRecipes } from "@/api/db/schema";
import create from "@/api/handlers/template-recipes/create";
import { toSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  LIBRARY_FORBIDDEN,
  libraryActor,
} from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  create,
  "a repeated recipe save keeps one recipe with the fields it was given",
  async (verify, fixture) => {
    const { testDb } = fixture;
    const { context, organizationId } = libraryActor(fixture);
    const recipe = {
      name: "Client name",
      definition: { fields: [{ path: "party", label: "Party" }] },
    };
    const input = (role: "intern" | "owner") =>
      createTestHandlerContext<Parameters<typeof create.handler>[0]>({
        ...context({ role, method: "PUT", route: "/v1/template-recipes" }),
        body: v.parse(create.config.body, recipe),
      });
    await verify({
      read: async () =>
        await testDb
          .select({
            id: templateRecipes.id,
            name: templateRecipes.name,
            definition: templateRecipes.definition,
          })
          .from(templateRecipes)
          .where(eq(templateRecipes.organizationId, organizationId)),
      before: [],
      refused: input("intern"),
      refusal: LIBRARY_FORBIDDEN,
      retry: () => input("owner"),
      replay: "stored-response",
      created: (id) => [{ id, ...recipe }],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, ...recipe, description: null }),
        readStoredTimestamps: async (id) => {
          const [row] = await testDb
            .select({ createdAt: templateRecipes.createdAt })
            .from(templateRecipes)
            .where(eq(templateRecipes.id, toSafeId<"templateRecipe">(id)));
          return row ?? panic("Missing created recipe");
        },
      },
      seededIds: [],
    });
  },
);
