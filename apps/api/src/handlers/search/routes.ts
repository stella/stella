import { Result } from "better-result";

import {
  createSearchSummaryChatThread,
  searchSummaryChatBodySchema,
} from "@/api/handlers/search/ai";
import searchCaseLawSection from "@/api/handlers/search/case-law";
import searchFacets from "@/api/handlers/search/facets/list";
import searchPreviewEndpoint from "@/api/handlers/search/preview";
import refineSearchEndpoint from "@/api/handlers/search/refine";
import searchAggregations from "@/api/handlers/search/results/aggregations";
import searchHits from "@/api/handlers/search/results/hits";
import searchResults from "@/api/handlers/search/results/list";
import summarizeSearchEndpoint from "@/api/handlers/search/summarize";
import { mount, routes } from "@/api/http/route";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readNewChatStart } from "@/api/lib/chat/new-chat-start";

const searchSummaryChatEndpoint = createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    permissions: { chat: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "search_ui" },
    body: searchSummaryChatBodySchema,
  } satisfies HandlerConfig,
  async function* ({
    body,
    featureAccessSnapshot,
    getActiveWorkspaceIds,
    getOrgAISettings,
    safeDb,
    scopedDb,
    session,
    user,
    recordAuditEvent,
  }) {
    const activeWorkspaceIds = yield* Result.await(
      Result.tryPromise(async () => await getActiveWorkspaceIds()),
    );
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await createSearchSummaryChatThread({
            organizationId: session.activeOrganizationId,
            runTarget: (
              await readNewChatStart({
                safeDb,
                owner: {
                  organizationId: session.activeOrganizationId,
                  userId: user.id,
                },
                settings: await getOrgAISettings(),
                featureAccessSnapshot,
                lastChoice: body,
              })
            ).runTarget,
            accessibleWorkspaceIds: activeWorkspaceIds,
            grantedScopes: session.grantedScopes,
            body,
            featureAccessSnapshot,
            safeDb,
            scopedDb,
            userId: user.id,
            recordAuditEvent,
          }),
      ),
    );

    return Result.ok(response);
  },
);

export const searchRoute = mount(
  [
    routes({
      "/": { POST: searchResults },
      "/hits": { POST: searchHits },
      "/aggregations": { POST: searchAggregations },
      "/facets": { POST: searchFacets },
      "/preview": { POST: searchPreviewEndpoint },
      "/refine": { POST: refineSearchEndpoint },
      "/summary": { POST: summarizeSearchEndpoint },
      "/summary/chat": { POST: searchSummaryChatEndpoint },
    }),
    // The public corpus, behind the same gate as every other case-law route.
    routes(
      { "/case-law": { POST: searchCaseLawSection } },
      { deployment: { type: "flag", flag: "FEATURE_PUBLIC_LAW" } },
    ),
  ],
  { prefix: "/search" },
);
