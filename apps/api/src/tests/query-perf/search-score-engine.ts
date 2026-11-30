import { Result } from "better-result";
import { spyOn } from "bun:test";

import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";

import {
  requestWorkAggregations,
  requestWorkHitFields,
} from "./request-work-engine";
import { REQUEST_WORK_HITS, REQUEST_WORK_MANIFEST } from "./request-work-seed";

/**
 * The scorecard's planted answers. Every servable fixture decision belongs to
 * one topic, by its position; a topic is two invented words no real query,
 * dictionary or function-word list holds, so a decision is an answer to a
 * query exactly when the query names its topic. The texts are authored for
 * the fixture; no user query is involved.
 */
export const SEARCH_SCORE_TOPICS = [
  ["alfakor", "alfaduo"],
  ["betamir", "betadon"],
  ["gamaxis", "gamaruk"],
  ["deltavon", "deltasep"],
  ["epsikar", "epsilun"],
  ["zetamol", "zetabir"],
  ["etarun", "etapol"],
  ["thetaps", "thetamik"],
] as const;

export const searchScoreTopicOf = (index: number) =>
  SEARCH_SCORE_TOPICS[index % SEARCH_SCORE_TOPICS.length] ??
  SEARCH_SCORE_TOPICS[0];

/** The fixture decisions an engine query names, in fixture order. */
const answersTo = (queryText: string) => {
  const folded = queryText.toLowerCase();
  return REQUEST_WORK_HITS.filter((_hit, index) =>
    searchScoreTopicOf(index).some((word) => folded.includes(word)),
  );
};

const textOf = (query: string | { query: unknown }): string =>
  typeof query === "string" ? query : JSON.stringify(query.query);

/** What one engine call asked for, the units the scorecard counts. */
type SearchScoreEngineCall = {
  method: "search" | "scoredSearch" | "aggregate";
  /** Hits asked for; zero for an aggregation. */
  requestedHits: number;
  startOffset: number;
  /** Disjunctions in the query: its `OR` operators, each one leaf more. */
  orLeaves: number;
  aggregations: number;
};

const orLeavesOf = (text: string) => (text.match(/\bOR\b/gu) ?? []).length;

/**
 * The engine for the scorecard: answers each query with the decisions whose
 * planted words it names, and records what every call asked for at the one
 * seam every search reaches the engine through.
 */
export const installSearchScoreEngine = () => {
  const engine = getCorpusIndexClient(REQUEST_WORK_MANIFEST.cluster);
  const calls: SearchScoreEngineCall[] = [];
  const spies = [
    spyOn(engine, "scoredSearch").mockImplementation(
      async ({ query, from, size }) => {
        const text = textOf(query);
        const answers = answersTo(text);
        calls.push({
          method: "scoredSearch",
          requestedHits: size,
          startOffset: from,
          orLeaves: orLeavesOf(text),
          aggregations: 0,
        });
        return await Promise.resolve(
          Result.ok({
            numHits: answers.length,
            hits: answers.slice(from, from + size).map((hit, rank) => ({
              fields: requestWorkHitFields(hit),
              score: answers.length - from - rank,
            })),
          }),
        );
      },
    ),
    spyOn(engine, "search").mockImplementation(
      async ({ query, maxHits, startOffset, snippetFields }) => {
        const answers = answersTo(query);
        const from = startOffset ?? 0;
        calls.push({
          method: "search",
          requestedHits: maxHits,
          startOffset: from,
          orLeaves: orLeavesOf(query),
          aggregations: 0,
        });
        const hits = answers.slice(from, from + maxHits);
        return await Promise.resolve(
          Result.ok({
            numHits: answers.length,
            hits: hits.map(requestWorkHitFields),
            snippets:
              snippetFields === undefined
                ? []
                : hits.map(() => ({ text: ["<b>planted</b> answer"] })),
          }),
        );
      },
    ),
    spyOn(engine, "aggregate").mockImplementation(async ({ query, aggs }) => {
      calls.push({
        method: "aggregate",
        requestedHits: 0,
        startOffset: 0,
        orLeaves: orLeavesOf(query),
        aggregations: Object.keys(aggs).length,
      });
      return await Promise.resolve(
        Result.ok(requestWorkAggregations(Object.keys(aggs))),
      );
    }),
  ];
  return {
    /** The calls made since the last take, which it clears. */
    take: (): SearchScoreEngineCall[] => calls.splice(0),
    restore: () => {
      for (const spy of spies) {
        spy.mockRestore();
      }
    },
  };
};

export type SearchScoreEngineWork = {
  engineRequests: number;
  engineSearchRounds: number;
  engineAggregations: number;
  engineRequestedHits: number;
  engineMaxStartOffset: number;
  engineOrLeaves: number;
};

/** One call's engine work, as the scorecard compares it. */
export const searchScoreEngineWork = (
  calls: readonly SearchScoreEngineCall[],
): SearchScoreEngineWork => ({
  engineRequests: calls.length,
  engineSearchRounds: calls.filter(({ method }) => method !== "aggregate")
    .length,
  engineAggregations: calls.reduce(
    (total, { aggregations }) => total + aggregations,
    0,
  ),
  engineRequestedHits: calls.reduce(
    (total, { requestedHits }) => total + requestedHits,
    0,
  ),
  engineMaxStartOffset: Math.max(
    0,
    ...calls.map(({ startOffset }) => startOffset),
  ),
  engineOrLeaves: calls.reduce((total, { orLeaves }) => total + orLeaves, 0),
});
