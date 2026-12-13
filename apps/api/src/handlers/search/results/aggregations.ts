import { Result } from "better-result";

import {
  searchAggregationsBodySchema,
  searchAggregationsHandler,
} from "@/api/handlers/search/search";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

/** `POST /v1/search/aggregations`: facet buckets and total count for global search. */
const searchAggregations = createSafeRootHandler(
  {
    effect: "read",
    contract: "patch",
    access: "read",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "search_ui" },
    body: searchAggregationsBodySchema,
    aggregateMutation: {
      type: "independent",
      reason:
        "Writes nothing: a search body, posted like the other palette searches.",
    },
  } satisfies HandlerConfig,
  async function* ({ body, getActiveWorkspaceIds, scopedDb, session, user }) {
    const activeWorkspaceIds = yield* Result.await(
      Result.tryPromise(async () => await getActiveWorkspaceIds()),
    );
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await searchAggregationsHandler({
            organizationId: session.activeOrganizationId,
            userId: user.id,
            accessibleWorkspaceIds: activeWorkspaceIds,
            grantedScopes: session.grantedScopes,
            body,
            scopedDb,
          }),
      ),
    );

    return Result.ok(response);
  },
);

export default searchAggregations;
