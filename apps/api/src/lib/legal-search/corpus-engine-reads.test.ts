import { Result } from "better-result";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

import {
  CORPUS_ENGINE_REQUEST_KIND,
  emptyCorpusEngineTally,
  reportCorpusEngineAnswer,
  runWithCorpusEngineTally,
} from "@/api/lib/legal-search/corpus-engine-answer";
import { corpusEngineReads } from "@/api/lib/legal-search/corpus-engine-reads";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";

const client = getCorpusIndexClient("q09");
const answer = () => {
  reportCorpusEngineAnswer({ engineMs: 1, numHits: 1, splits: 1 });
};
let aggregateSpy: ReturnType<typeof spyOn<typeof client, "aggregate">>;

beforeEach(() => {
  spyOn(client, "search").mockImplementation(async () => {
    answer();
    return await Promise.resolve(
      Result.ok({ numHits: 1, hits: [], snippets: [] }),
    );
  });
  spyOn(client, "scoredSearch").mockImplementation(async () => {
    answer();
    return await Promise.resolve(Result.ok({ numHits: 1, hits: [] }));
  });
  aggregateSpy = spyOn(client, "aggregate").mockImplementation(async () => {
    answer();
    return await Promise.resolve(Result.ok({ decisions: { value: 1 } }));
  });
});

afterEach(() => {
  mock.restore();
});

const query = {
  observer: "unobserved" as const,
  indexId: "case_law_v7_cs_sk",
  query: "text:smlouva",
};

test.each(
  Object.values(CORPUS_ENGINE_REQUEST_KIND).flatMap((kind) =>
    (["search", "scoredSearch", "aggregate"] as const).map((method) => ({
      kind,
      method,
    })),
  ),
)(
  "a $method read through corpusEngineReads counts as $kind, and only as $kind",
  async ({ kind, method }) => {
    const reads = corpusEngineReads("q09", kind);
    const tally = emptyCorpusEngineTally();
    await runWithCorpusEngineTally(tally, async () => {
      switch (method) {
        case "search":
          return await reads.search({ ...query, maxHits: 0 });
        case "scoredSearch":
          return await reads.scoredSearch({
            ...query,
            from: 0,
            size: 1,
            fields: ["document_id"],
            requiredFields: ["document_id"],
          });
        case "aggregate":
          return await reads.aggregate({ ...query, aggs: {} });
        default:
          return method satisfies never;
      }
    });

    expect(
      Object.entries(tally).flatMap(([counted, { requests }]) =>
        requests === 0 ? [] : [[counted, requests]],
      ),
    ).toEqual([[kind, 1]]);
  },
);

test("the reads pass the caller's input to the client and return its answer unchanged", async () => {
  const reads = corpusEngineReads("q09", CORPUS_ENGINE_REQUEST_KIND.facets);
  const input = { ...query, filter: 'jurisdiction:"CZE"', aggs: { a: {} } };

  const result = await reads.aggregate(input);

  expect(aggregateSpy.mock.calls).toEqual([[input]]);
  expect(result.isOk() && result.value).toEqual({ decisions: { value: 1 } });
});
