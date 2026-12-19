import remove from "@/api/handlers/search-history/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withHistoryRemoval } from "@/api/tests/helpers/search-history-removal";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "deleting a search after a user switch preserves every other entry and records one import barrier",
  async (verify, databaseUrl) => {
    await withHistoryRemoval(
      databaseUrl,
      async ({ read, before, context, owner, target, otherMember }) => {
        const input = (expectedUserId: typeof owner.userId) =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
            ...context,
            params: { entryId: target.id },
            query: { ...context.query, expectedUserId },
          });
        await verify({
          read,
          before,
          refused: input(otherMember.userId),
          refusal: {
            code: 409,
            response: {
              message:
                "Your signed-in scope changed. List history again with search-history.list and use its scope for this mutation.",
            },
          },
          retry: input(owner.userId),
          success: { id: target.id },
          after: {
            ids: before.ids.difference(new Set([target.id])),
            owners: [{ ...owner, clearedAt: null, legacyCutoff: false }],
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
