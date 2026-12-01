import { Result } from "better-result";
import { spyOn } from "bun:test";

import { caseLawSearchPhrasingInContext } from "@/api/handlers/case-law/decisions/search-telemetry";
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
  /**
   * How many engine round trips the call waited through before this one
   * started, plus one: one more than the deepest call it could have waited
   * on (see `createEngineChains`).
   *
   * It can overstate: the fake answers at once, so an arm that awaits a
   * database read before its engine call is counted after every engine call
   * started beside it, where in production the two would overlap. A drop is
   * only read as a saving after checking that the arms it concerns do not
   * wait on a database read before their engine call.
   */
  depth: number;
};

const orLeavesOf = (text: string) => (text.match(/\bOR\b/gu) ?? []).length;

/**
 * The waits between engine calls, per phrasing. A call can only have waited
 * on one that settled before it started, in its own phrasing or outside any
 * (the call's own reads before and after its phrasings); a call's phrasings
 * run beside each other, so one never waits on another's calls. The fake
 * answers within microtasks, so a call started before a database read has
 * settled before the read answers, and the depth is the same on every run.
 */
const createEngineChains = () => {
  const settled = new Map<number | "call", number[]>();
  return {
    start: () => {
      const phrasing = caseLawSearchPhrasingInContext();
      const waitedOn =
        phrasing === undefined
          ? [...settled.values()].flat()
          : [...(settled.get("call") ?? []), ...(settled.get(phrasing) ?? [])];
      const depth = 1 + Math.max(0, ...waitedOn);
      const key = phrasing ?? "call";
      return {
        depth,
        settle: () => {
          settled.set(key, [...(settled.get(key) ?? []), depth]);
        },
      };
    },
    clear: () => {
      settled.clear();
    },
  };
};

/**
 * The engine for the scorecard: answers each query with the decisions whose
 * planted words it names, and records what every call asked for at the one
 * seam every search reaches the engine through.
 */
export const installSearchScoreEngine = () => {
  const engine = getCorpusIndexClient(REQUEST_WORK_MANIFEST.cluster);
  const calls: SearchScoreEngineCall[] = [];
  const chains = createEngineChains();
  const spies = [
    spyOn(engine, "scoredSearch").mockImplementation(
      async ({ query, from, size }) => {
        const text = textOf(query);
        const answers = answersTo(text);
        const chain = chains.start();
        calls.push({
          method: "scoredSearch",
          requestedHits: size,
          startOffset: from,
          orLeaves: orLeavesOf(text),
          aggregations: 0,
          depth: chain.depth,
        });
        const answer = await Promise.resolve(
          Result.ok({
            numHits: answers.length,
            hits: answers.slice(from, from + size).map((hit, rank) => ({
              fields: requestWorkHitFields(hit),
              score: answers.length - from - rank,
            })),
          }),
        );
        chain.settle();
        return answer;
      },
    ),
    spyOn(engine, "search").mockImplementation(
      async ({ query, maxHits, startOffset, snippetFields }) => {
        const answers = answersTo(query);
        const from = startOffset ?? 0;
        const chain = chains.start();
        calls.push({
          method: "search",
          requestedHits: maxHits,
          startOffset: from,
          orLeaves: orLeavesOf(query),
          aggregations: 0,
          depth: chain.depth,
        });
        const hits = answers.slice(from, from + maxHits);
        const answer = await Promise.resolve(
          Result.ok({
            numHits: answers.length,
            hits: hits.map(requestWorkHitFields),
            snippets:
              snippetFields === undefined
                ? []
                : hits.map(() => ({ text: ["<b>planted</b> answer"] })),
          }),
        );
        chain.settle();
        return answer;
      },
    ),
    spyOn(engine, "aggregate").mockImplementation(async ({ query, aggs }) => {
      const chain = chains.start();
      calls.push({
        method: "aggregate",
        requestedHits: 0,
        startOffset: 0,
        orLeaves: orLeavesOf(query),
        aggregations: Object.keys(aggs).length,
        depth: chain.depth,
      });
      const answer = await Promise.resolve(
        Result.ok(requestWorkAggregations(Object.keys(aggs))),
      );
      chain.settle();
      return answer;
    }),
  ];
  return {
    /** The calls made since the last take, which it clears. */
    take: (): SearchScoreEngineCall[] => {
      chains.clear();
      return calls.splice(0);
    },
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
  /** The longest chain of engine round trips one waited on the next. */
  engineDepth: number;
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
  engineDepth: Math.max(0, ...calls.map(({ depth }) => depth)),
});
