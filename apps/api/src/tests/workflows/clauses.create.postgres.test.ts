import * as v from "valibot";

import { CATEGORY_NOT_FOUND_ERROR_CODE } from "@stll/api-contract/error";

import createClause from "@/api/handlers/clauses/create";
import importClauses from "@/api/handlers/clauses/import";
import { createSafeId } from "@/api/lib/branded-types";
import { withClauseCapacity } from "@/api/tests/helpers/clause-capacity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createClause,
  "a manually saved clause occupies the last slot once before a concurrent CSV import, also when it is sent twice",
  async (verify, databaseUrl) => {
    await withClauseCapacity(
      databaseUrl,
      async ({
        context,
        title,
        body,
        read,
        before,
        created,
        seededIds,
        readStoredTimestamps,
      }) => {
        const url = "https://example.test/v1/clauses";
        const compete = async () =>
          await importClauses.handler(
            createTestHandlerContext<
              Parameters<typeof importClauses.handler>[0]
            >({
              ...context(
                "owner",
                undefined,
                new Request(`${url}/import`, { method: "POST" }),
              ),
              body: {
                file: new File(
                  [
                    "slug,title,body,tags\ndelivery,Delivery,Deliver within ten days.,shipping",
                  ],
                  "terms.csv",
                  { type: "text/csv" },
                ),
              },
            }),
          );
        const input = (
          categoryId?: string,
          competing?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof createClause.handler>[0]>({
            ...context("owner", competing, new Request(url, { method: "PUT" })),
            body: v.parse(createClause.config.body, {
              title,
              body,
              ...(categoryId && { categoryId }),
            }),
          });
        await verify({
          read,
          before,
          created,
          seededIds,
          createdResponse: {
            idKey: "id",
            expected: (id) => ({
              id,
              title,
              categoryId: null,
              currentVersion: 1,
            }),
            readStoredTimestamps,
          },
          refused: input(createSafeId<"clauseCategory">()),
          refusal: {
            code: 404,
            response: {
              code: CATEGORY_NOT_FOUND_ERROR_CODE,
              message: "Category not found",
            },
          },
          retry: () => input(undefined, compete),
          replay: "stored-response",
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
