import clear from "@/api/handlers/search-history/clear";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withHistoryRemoval } from "@/api/tests/helpers/search-history-removal";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  clear,
  "a country clear includes legacy searches and preserves other countries and owners",
  async (verify, databaseUrl) => {
    await withHistoryRemoval(
      databaseUrl,
      async ({
        read,
        before,
        context,
        owner,
        survivorIds,
        unchangedOwners,
      }) => {
        const input = (activeOrganizationId: typeof owner.organizationId) =>
          createTestHandlerContext<Parameters<typeof clear.handler>[0]>({
            ...context,
            session: { activeOrganizationId },
            query: { country: "CZE" },
          });
        const notJoined = brandPersistedOrganizationId(
          mintAuthProviderIdValue(),
        );
        await verify({
          read,
          before,
          refused: input(notJoined),
          refusal: {
            code: 403,
            response: {
              message:
                "Organization membership is required to write search history.",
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
