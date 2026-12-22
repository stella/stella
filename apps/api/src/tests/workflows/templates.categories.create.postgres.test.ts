import * as v from "valibot";

import createCategory from "@/api/handlers/templates/categories/create";
import deleteCategory from "@/api/handlers/templates/categories/delete";
import { withCategoryCreation } from "@/api/tests/helpers/category-creation";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createCategory,
  "template category creation observes a removed parent and admits one child at the final slot",
  async (verify, databaseUrl) => {
    await withCategoryCreation(
      databaseUrl,
      async (scenario) => {
        await verify(scenario);
      },
      {
        tree: "template",
        create: createCategory.handler,
        input: (context, body, compete) =>
          createTestHandlerContext<
            Parameters<typeof createCategory.handler>[0]
          >({
            ...context(
              "owner",
              compete,
              new Request("https://example.test/v1/template-categories", {
                method: "PUT",
              }),
            ),
            body: v.parse(createCategory.config.body, body),
          }),
        remove: async (context, categoryId, compete) =>
          await deleteCategory.handler(
            createTestHandlerContext<
              Parameters<typeof deleteCategory.handler>[0]
            >({
              ...context(
                "owner",
                compete,
                new Request(
                  `https://example.test/v1/template-categories/${categoryId}`,
                  { method: "DELETE" },
                ),
              ),
              params: v.parse(deleteCategory.config.params, { categoryId }),
            }),
          ),
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
