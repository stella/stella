import searchCaseLawSection from "@/api/handlers/search/case-law";
import searchFacets from "@/api/handlers/search/facets/list";
import searchPreviewEndpoint from "@/api/handlers/search/preview";
import refineSearchEndpoint from "@/api/handlers/search/refine";
import searchAggregations from "@/api/handlers/search/results/aggregations";
import searchHits from "@/api/handlers/search/results/hits";
import searchResults from "@/api/handlers/search/results/list";
import summarizeSearchEndpoint from "@/api/handlers/search/summarize";
import searchSummaryChatEndpoint from "@/api/handlers/search/summary-chat";
import { mount, routes } from "@/api/http/route";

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
