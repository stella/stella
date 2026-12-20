import deleteEntry from "@/api/handlers/workspaces/anonymization-allowlist/delete";
import { withAnonymizationWorkflow } from "@/api/tests/helpers/anonymization-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteEntry,
  "removing a document exception preserves matching matter and organization exceptions",
  async (verify, databaseUrl) => {
    await withAnonymizationWorkflow(
      databaseUrl,
      async ({
        read,
        before,
        context,
        workspaceId,
        documentEntry,
        firmEntry,
        matterEntry,
        event,
        refusal,
      }) => {
        const remove = (entryId: typeof documentEntry.id) =>
          createTestHandlerContext<Parameters<typeof deleteEntry.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/workspaces/${workspaceId}/anonymization-allowlist/${entryId}`,
                { method: "DELETE" },
              ),
              "/v1/workspaces/:workspaceId/anonymization-allowlist/:entryId",
            ),
            params: { workspaceId, entryId },
          });
        const after = {
          ...before,
          entries: new Set([matterEntry, firmEntry]),
          events: [
            {
              ...event,
              changes: {
                anonymizationAllowlist: {
                  old: { removed: documentEntry },
                  new: null,
                },
              },
            },
          ],
        };
        await verify({
          read,
          before,
          refused: remove(firmEntry.id),
          refusal,
          retry: () => remove(documentEntry.id),
          replay: refusal,
          success: { success: true },
          after,
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
