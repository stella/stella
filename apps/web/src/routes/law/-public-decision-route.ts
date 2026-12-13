import type { QueryClient } from "@tanstack/react-query";

import type { PublicDecisionSearch } from "@/routes/law/-case-detail-search";
import { loadPublicCaseLawDecisionRoute } from "@/routes/law/-case-detail.logic";
import type { PublicDecisionRouteParams } from "@/routes/law/-case-detail.logic";

// Loader shared by the decision routes with and without a language segment;
// each route file keeps its own `createFileRoute` call so route generation
// still sees it.

type PublicDecisionLoaderContext = {
  context: { queryClient: QueryClient };
  deps: PublicDecisionSearch;
  location: { hash: string };
  params: PublicDecisionRouteParams;
};

export const loadPublicDecisionRoute = async ({
  context: { queryClient },
  deps,
  location,
  params,
}: PublicDecisionLoaderContext) =>
  await loadPublicCaseLawDecisionRoute({
    hash: location.hash,
    params,
    queryClient,
    search: deps,
  });
