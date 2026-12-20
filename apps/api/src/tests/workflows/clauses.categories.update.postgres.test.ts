import { setSystemTime } from "bun:test";
import * as v from "valibot";

import updateCategory from "@/api/handlers/clauses/categories/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { TREE_PARENT_CYCLE_ERROR_CODE } from "@/api/lib/db/tree-parent-guard";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateCategory,
  "moving a clause category rejects a cycle and preserves the subtree, filed clauses and template links",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({
        context,
        actorUserId,
        read,
        before,
        childId,
        target: { categoryId },
      }) => {
        const input = (parentId: typeof categoryId | null) =>
          createTestHandlerContext<
            Parameters<typeof updateCategory.handler>[0]
          >({
            ...context(
              "owner",
              new Request(
                `https://example.test/v1/clause-categories/${categoryId}`,
                { method: "POST" },
              ),
            ),
            params: { categoryId },
            body: v.parse(updateCategory.config.body, { parentId }),
          });
        const updatedAt = new Date("2026-01-02T10:00:00Z");
        setSystemTime(updatedAt);
        try {
          await verify({
            read,
            before,
            refused: input(childId),
            refusal: {
              code: 400,
              response: {
                code: TREE_PARENT_CYCLE_ERROR_CODE,
                message: "Cannot create circular category hierarchy",
                retryable: false,
              },
            },
            retry: input(null),
            success: {
              id: categoryId,
              name: "Duration",
              description: null,
              parentId: null,
              sortOrder: 0,
              updatedAt,
            },
            after: {
              ...before,
              parents: { ...before.parents, [categoryId]: null },
              events: [
                {
                  userId: actorUserId,
                  action: AUDIT_ACTION.UPDATE,
                  resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_CATEGORY,
                  resourceId: categoryId,
                },
              ],
            },
          });
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
