import * as v from "valibot";

import deleteClause from "@/api/handlers/clauses/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteClause,
  "after refusal, deleting a clause removes its history and leaves a recognizable template slot",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({ context, actorUserId, read, before, target, sibling, link }) => {
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof deleteClause.handler>[0]>({
            ...context(role),
            params: v.parse(deleteClause.config.params, {
              clauseId: target.id,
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
            parents: before.parents,
            clauses: { [sibling.id]: sibling },
            variants: [],
            versions: [],
            links: [
              {
                ...link,
                clauseId: null,
                clauseVariantId: null,
                clauseVersionId: null,
              },
            ],
            events: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.CLAUSE,
                resourceId: target.id,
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
