import { Result } from "better-result";
import { spyOn } from "bun:test";

import { CASE_LAW_RANKING_SIGNAL_FIELDS } from "@/api/lib/legal-search/case-law-ranking-signals";
import type { CorpusEngineReadMethod } from "@/api/lib/legal-search/corpus-engine-reads";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";

import {
  REQUEST_WORK_HITS,
  REQUEST_WORK_HOME,
  REQUEST_WORK_MANIFEST,
  REQUEST_WORK_VALUES,
  type RequestWorkHit,
} from "./request-work-seed";

/**
 * The search engine for the request work harness: every query matches the
 * fixture's servable decisions, in their order, whatever its words. The
 * engine is not the database, so what it answers only decides which
 * candidates the request then reads; holding them fixed holds the database
 * work a request must do fixed, at every corpus size.
 */
export const requestWorkHitFields = ({
  id,
  revision,
  court,
}: RequestWorkHit) => ({
  document_id: id,
  projection_revision: revision,
  anchor_id: `${id}-p1`,
  court,
  jurisdiction: REQUEST_WORK_HOME,
  [CASE_LAW_RANKING_SIGNAL_FIELDS.citationAuthorityBucket]: 0,
  [CASE_LAW_RANKING_SIGNAL_FIELDS.passageCount]: 1,
  [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupShared]: false,
  [CASE_LAW_RANKING_SIGNAL_FIELDS.courtId]: null,
  [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupKey]: null,
});

const page = (from: number, size: number) =>
  REQUEST_WORK_HITS.slice(from, from + size);

/**
 * Aggregations: the decision counts, exact term coverage of nothing, and one
 * bucket per facet.
 */
const aggregation = (name: string): unknown => {
  switch (name) {
    case "total":
    case "decisions":
      return { value: REQUEST_WORK_HITS.length };
    case "term_coverage":
      return {
        buckets: [],
        sum_other_doc_count: 0,
        doc_count_error_upper_bound: 0,
      };
    default:
      return {
        sum_other_doc_count: 0,
        doc_count_error_upper_bound: 0,
        buckets: [
          {
            key: REQUEST_WORK_VALUES.court.hit,
            doc_count: REQUEST_WORK_HITS.length,
            decisions: { value: REQUEST_WORK_HITS.length },
            years: { buckets: [] },
          },
        ],
      };
  }
};

export const requestWorkAggregations = (
  names: readonly string[],
): Record<string, unknown> =>
  Object.fromEntries(names.map((name) => [name, aggregation(name)]));

type InstallRequestWorkEngineOptions = {
  /** Called as each engine call starts, in the context of its caller. */
  onCall?: () => void;
};

export const installRequestWorkEngine = ({
  onCall = () => undefined,
}: InstallRequestWorkEngineOptions = {}) => {
  const engine = getCorpusIndexClient(REQUEST_WORK_MANIFEST.cluster);
  const answer = async <T>(value: T): Promise<T> => {
    onCall();
    return await Promise.resolve(value);
  };
  // Every read method is faked: one left out would reach a real endpoint.
  const spies = {
    scoredSearch: spyOn(engine, "scoredSearch").mockImplementation(
      async ({ from, size }) =>
        await answer(
          Result.ok({
            numHits: REQUEST_WORK_HITS.length,
            hits: page(from, size).map((hit) => ({
              fields: requestWorkHitFields(hit),
              score: 1,
            })),
          }),
        ),
    ),
    search: spyOn(engine, "search").mockImplementation(
      async ({ maxHits, startOffset, snippetFields }) => {
        const hits = page(startOffset ?? 0, maxHits);
        return await answer(
          Result.ok({
            numHits: REQUEST_WORK_HITS.length,
            hits: hits.map(requestWorkHitFields),
            snippets:
              snippetFields === undefined
                ? []
                : hits.map(() => ({ text: ["<b>náhrada</b> škody"] })),
          }),
        );
      },
    ),
    aggregate: spyOn(engine, "aggregate").mockImplementation(
      async ({ aggs }) =>
        await answer(Result.ok(requestWorkAggregations(Object.keys(aggs)))),
    ),
    aggregateBatch: spyOn(engine, "aggregateBatch").mockImplementation(
      async ({ aggregations }) =>
        await answer(
          aggregations.map((asked) => ({
            aggregation: asked,
            answer: Result.ok(requestWorkAggregations(Object.keys(asked.aggs))),
          })),
        ),
    ),
  } satisfies Record<CorpusEngineReadMethod, unknown>;
  return () => {
    for (const spy of Object.values(spies)) {
      spy.mockRestore();
    }
  };
};
