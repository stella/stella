import {
  type CorpusEngineRequestKind,
  runAsCorpusEngineRequest,
} from "@/api/lib/legal-search/corpus-engine-answer";
import type { QuickwitCluster } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  type CorpusIndexAggregateBatchInput,
  type CorpusIndexBatchedAggregation,
  getCorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";

type CorpusIndexClient = ReturnType<typeof getCorpusIndexClient>;

/**
 * The search reads of `cluster`'s client, each counted as `kind` where a
 * search adds up the time the engine reports per kind of request. The reads
 * are the client's own: same requests, same answers.
 */
export const corpusEngineReads = (
  cluster: QuickwitCluster,
  kind: CorpusEngineRequestKind,
) => {
  const client = getCorpusIndexClient(cluster);
  return {
    search: async (input: Parameters<CorpusIndexClient["search"]>[0]) =>
      await runAsCorpusEngineRequest(
        kind,
        async () => await client.search(input),
      ),
    scoredSearch: async (
      input: Parameters<CorpusIndexClient["scoredSearch"]>[0],
    ) =>
      await runAsCorpusEngineRequest(
        kind,
        async () => await client.scoredSearch(input),
      ),
    aggregate: async (input: Parameters<CorpusIndexClient["aggregate"]>[0]) =>
      await runAsCorpusEngineRequest(
        kind,
        async () => await client.aggregate(input),
      ),
    aggregateBatch: async <TAggregation extends CorpusIndexBatchedAggregation>(
      input: CorpusIndexAggregateBatchInput<TAggregation>,
    ) =>
      await runAsCorpusEngineRequest(
        kind,
        async () => await client.aggregateBatch(input),
      ),
  };
};

/**
 * The client methods a search reads through. A fake engine stubs every one
 * of them (`satisfies Record<CorpusEngineReadMethod, ...>`), so a read added
 * here cannot reach a real endpoint from a test that fakes the others.
 */
export type CorpusEngineReadMethod = keyof ReturnType<typeof corpusEngineReads>;
