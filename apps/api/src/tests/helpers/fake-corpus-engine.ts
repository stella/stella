import { spyOn } from "bun:test";

import type { CorpusEngineReadMethod } from "@/api/lib/legal-search/corpus-engine-reads";
import type { CorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";

type FakeCorpusEngineAnswers = Pick<
  CorpusIndexClient,
  "aggregate" | "scoredSearch" | "search"
>;

/**
 * Answers every read a search makes through `engine`, so none reaches a real
 * endpoint: a read method added to `corpusEngineReads` does not compile here
 * until it is faked. A batch is answered one aggregation at a time by
 * `aggregate`, as the engine answers it.
 */
export const installFakeCorpusEngine = (
  engine: CorpusIndexClient,
  { aggregate, scoredSearch, search }: FakeCorpusEngineAnswers,
) => {
  const spies = {
    aggregate: spyOn(engine, "aggregate").mockImplementation(aggregate),
    aggregateBatch: spyOn(engine, "aggregateBatch").mockImplementation(
      async ({ aggregations, ...request }) =>
        await Promise.all(
          aggregations.map(async (aggregation) => ({
            aggregation,
            answer: await aggregate({
              ...request,
              query: aggregation.query,
              aggs: aggregation.aggs,
            }),
          })),
        ),
    ),
    scoredSearch: spyOn(engine, "scoredSearch").mockImplementation(
      scoredSearch,
    ),
    search: spyOn(engine, "search").mockImplementation(search),
  } satisfies Record<CorpusEngineReadMethod, unknown>;
  return {
    spies,
    restore: () => {
      for (const spy of Object.values(spies)) {
        spy.mockRestore();
      }
    },
  };
};
