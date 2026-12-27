import * as v from "valibot";

import deleteClauseCategory from "@/api/handlers/clauses/categories/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteClauseCategory,
  "after refusal, deleting a category reparents its children and unfiles only its own clauses",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({
        context,
        actorUserId,
        read,
        before,
        parentId,
        childId,
        target,
        sibling,
      }) => {
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<
            Parameters<typeof deleteClauseCategory.handler>[0]
          >({
            ...context(role),
            params: v.parse(deleteClauseCategory.config.params, {
              categoryId: target.categoryId,
            }),
          });
        const scenario = {
          read,
          before,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: {},
          after: {
            ...before,
            parents: { [parentId]: null, [childId]: parentId },
            clauses: {
              [target.id]: {
                ...target,
                categoryId: null,
                updatedAt: new Date(target.updatedAt.getTime() + 1),
              },
              [sibling.id]: sibling,
            },
            events: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_CATEGORY,
                resourceId: target.categoryId,
              },
            ],
          },
        };
        await verify(scenario);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
