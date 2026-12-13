import { panic } from "better-result";

import searchAggregations from "@/api/handlers/search/results/aggregations";
import searchHits from "@/api/handlers/search/results/hits";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";

/** Measures ranked global search hits without facet or total-count queries. */
export const globalSearchHitsScalingScenario = {
  name: "global search hits",
  definition: searchHits,
  measure: async (context: Parameters<typeof searchHits.handler>[0]) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await searchHits.handler(context);
      if (response instanceof HttpStatusResponse) {
        panic("Global search hits scaling requires a successful response");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.hits.length,
      };
    }),
};

/** Measures global search facet buckets and total count without hit queries. */
export const globalSearchAggregationsScalingScenario = {
  name: "global search aggregations",
  definition: searchAggregations,
  measure: async (context: Parameters<typeof searchAggregations.handler>[0]) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await searchAggregations.handler(context);
      if (response instanceof HttpStatusResponse) {
        panic(
          "Global search aggregations scaling requires a successful response",
        );
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows:
          response.facets.type.length +
          response.facets.workspace.length +
          response.facets.editor.length +
          response.facets.mimeType.length,
      };
    }),
};
