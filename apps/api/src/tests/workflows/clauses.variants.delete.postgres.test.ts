import * as v from "valibot";

import deleteVariant from "@/api/handlers/clauses/variants/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteVariant,
  "after refusal, deleting a variant retains its template label and the original clause history",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({ context, actorUserId, read, before, target, link }) => {
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof deleteVariant.handler>[0]>(
            {
              ...context(role),
              params: v.parse(deleteVariant.config.params, {
                clauseId: target.id,
                variantId: link.clauseVariantId,
              }),
            },
          );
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
            variants: [],
            links: [{ ...link, clauseVariantId: null }],
            events: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_VARIANT,
                resourceId: link.clauseVariantId,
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
