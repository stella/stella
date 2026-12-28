import remove from "@/api/handlers/search-history/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withHistoryRemoval } from "@/api/tests/helpers/search-history-removal";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "deleting a search preserves every other entry and records one import barrier",
  async (verify, databaseUrl) => {
    await withHistoryRemoval(
      databaseUrl,
      async ({ read, before, context, owner, target, otherMember }) => {
        const input = ({ id }: typeof target) =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
            ...context,
            params: { entryId: id },
          });
        await verify({
          read,
          before,
          refused: input(otherMember),
          refusal: {
            code: 404,
            response: {
              message:
                "Search history entry not found: list your history with `search-history.list` for current ids.",
            },
          },
          retry: input(target),
          success: { id: target.id },
          after: {
            ids: before.ids.difference(new Set([target.id])),
            owners: before.owners,
            clears: [],
            tombstones: [
              { ...owner, kind: "search", lookupKey: target.lookupKey },
            ],
            events: [
              {
                ...owner,
                action: AUDIT_ACTION.DELETE,
                resourceId: target.id,
                metadata: { operation: "delete", entryCount: 1, kinds: [] },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
