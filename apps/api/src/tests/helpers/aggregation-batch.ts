import type {
  CorpusIndexAggregateBatchInput,
  CorpusIndexBatchedAggregation,
  CorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";

/** A batch reader whose searches `aggregate` answers one by one. */
export const batchAnsweredBy =
  (aggregate: CorpusIndexClient["aggregate"]) =>
  async <TAggregation extends CorpusIndexBatchedAggregation>({
    aggregations,
    ...request
  }: CorpusIndexAggregateBatchInput<TAggregation>) =>
    await Promise.all(
      aggregations.map(async (aggregation) => ({
        aggregation,
        answer: await aggregate({
          ...request,
          query: aggregation.query,
          aggs: aggregation.aggs,
        }),
      })),
    );
