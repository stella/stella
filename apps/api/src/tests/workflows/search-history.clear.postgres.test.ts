import clear from "@/api/handlers/search-history/clear";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withHistoryRemoval } from "@/api/tests/helpers/search-history-removal";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  clear,
  "a country clear after an organization switch includes legacy searches and preserves other countries and owners",
  async (verify, databaseUrl) => {
    await withHistoryRemoval(
      databaseUrl,
      async ({
        read,
        before,
        context,
        owner,
        otherOrganizationId,
        survivorIds,
        unchangedOwners,
      }) => {
        const input = (expectedOrganizationId: typeof owner.organizationId) =>
          createTestHandlerContext<Parameters<typeof clear.handler>[0]>({
            ...context,
            query: { ...context.query, expectedOrganizationId, country: "CZE" },
          });
        await verify({
          read,
          before,
          refused: input(otherOrganizationId),
          refusal: {
            code: 409,
            response: {
              message:
                "Your signed-in scope changed. List history again with search-history.list and use its scope for this mutation.",
            },
          },
          retry: input(owner.organizationId),
          success: { deleted: 3 },
          after: {
            ids: new Set(survivorIds),
            owners: new Set([
              ...unchangedOwners,
              { ...owner, clearedAt: null, legacyCutoff: true },
            ]),
            clears: [{ ...owner, country: "CZE" }],
            tombstones: [],
            events: [
              {
                ...owner,
                action: AUDIT_ACTION.DELETE,
                resourceId: owner.userId,
                metadata: { operation: "clear", entryCount: 3, kinds: [] },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
