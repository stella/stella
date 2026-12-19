import { expect } from "bun:test";

import deleteTerm from "@/api/handlers/workspaces/anonymization-terms/delete";
import { unwrapStatus } from "@/api/http/status";
import { withAnonymizationWorkflow } from "@/api/tests/helpers/anonymization-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteTerm,
  "removing one matter term preserves the other term and the matching organization default",
  async (verify, databaseUrl) => {
    await withAnonymizationWorkflow(
      databaseUrl,
      async ({
        read,
        before,
        context,
        workspaceId,
        term,
        firmTerm,
        otherTerm,
        event,
        refusal,
      }) => {
        const remove = (entryId: typeof term.id) =>
          createTestHandlerContext<Parameters<typeof deleteTerm.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/workspaces/${workspaceId}/anonymization-terms/${entryId}`,
                { method: "DELETE" },
              ),
              "/v1/workspaces/:workspaceId/anonymization-terms/:entryId",
            ),
            params: { workspaceId, entryId },
          });
        const after = {
          ...before,
          terms: new Set([otherTerm, firmTerm]),
          events: [
            {
              ...event,
              changes: {
                anonymizationTerms: { old: { removed: term }, new: null },
              },
            },
          ],
        };
        await verify({
          read,
          before,
          refused: remove(firmTerm.id),
          refusal,
          retry: remove(term.id),
          success: { success: true },
          after,
        });
        expect(unwrapStatus(await deleteTerm.handler(remove(term.id)))).toEqual(
          { code: refusal.code, value: refusal.response },
        );
        expect(await read()).toEqual(after);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
