import { panic, Result } from "better-result";
import { spyOn } from "bun:test";

import { sleep } from "@stll/concurrency/sleep";

import { caseLawSearchPhrasingInContext } from "@/api/handlers/case-law/decisions/search-telemetry";
import { CASE_LAW_RANKING_SIGNAL_FIELDS } from "@/api/lib/legal-search/case-law-ranking-signals";
import {
  type CorpusEngineRequestKind,
  corpusEngineRequestKindInContext,
} from "@/api/lib/legal-search/corpus-engine-answer";
import type { CorpusEngineReadMethod } from "@/api/lib/legal-search/corpus-engine-reads";
import {
  type CorpusSearchAdmissionGate,
  reportCorpusAdmissionWait,
} from "@/api/lib/legal-search/corpus-index-admission";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";

import {
  requestWorkAggregations,
  requestWorkHitFields,
} from "./request-work-engine";
import {
  REQUEST_WORK_BROAD_HITS,
  REQUEST_WORK_HITS,
  REQUEST_WORK_MANIFEST,
  type RequestWorkBroadHit,
  type RequestWorkHit,
} from "./request-work-seed";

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

/**
 * The broad topic: answered by the broad decisions the scorecard's fixture
 * plants with `broadTopic` (`REQUEST_WORK_BROAD_HITS`), no other topic's.
 */
export const SEARCH_SCORE_BROAD_TOPIC = ["omnidur", "omnilat"] as const;

/**
 * How many fixture decisions hold every planted word a query names, as a
 * count of decisions holding all of a query's words does: a decision holds
 * the words of its own topic only (the broad topic is one more topic), so a
 * query naming words of two topics has none.
 */
const holdersOfEvery = (queryText: string) => {
  const folded = queryText.toLowerCase();
  const topics = new Set(
    [...SEARCH_SCORE_TOPICS, SEARCH_SCORE_BROAD_TOPIC].flatMap(
      (words, topic) =>
        words.some((word) => folded.includes(word)) ? [topic] : [],
    ),
  );
  return topics.size === 1 ? answersTo(queryText).length : 0;
};

/** The fixture decisions an engine query names, in fixture order. */
const answersTo = (
  queryText: string,
): readonly (RequestWorkHit | RequestWorkBroadHit)[] => {
  const folded = queryText.toLowerCase();
  if (SEARCH_SCORE_BROAD_TOPIC.some((word) => folded.includes(word))) {
    return REQUEST_WORK_BROAD_HITS;
  }
  return REQUEST_WORK_HITS.filter((_hit, index) =>
    searchScoreTopicOf(index).some((word) => folded.includes(word)),
  );
};

/** A hit's stored fields; a broad decision carries its own ranking signals. */
const hitFieldsOf = (
  hit: RequestWorkHit | RequestWorkBroadHit,
  groups: ReadonlyMap<string, string | null>,
) => {
  if (!("authorityBucket" in hit)) {
    const group = groups.get(hit.id);
    if (group === undefined) {
      return panic("Score hit has no seeded decision");
    }
    return {
      ...requestWorkHitFields(hit),
      [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupKey]: group,
      [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupShared]: group !== null,
    };
  }
  return {
    ...requestWorkHitFields(hit),
    [CASE_LAW_RANKING_SIGNAL_FIELDS.citationAuthorityBucket]:
      hit.authorityBucket,
    [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupKey]: hit.languageGroupKey,
    [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupShared]:
      hit.languageGroupShared,
  };
};

const textOf = (query: string | { query: unknown }): string =>
  typeof query === "string" ? query : JSON.stringify(query.query);

/**
 * What each client method reads: hits (a search round) or aggregations. A
 * multi-search of aggregations is one request carrying several.
 */
const SEARCH_SCORE_METHOD_READS = {
  search: "hits",
  scoredSearch: "hits",
  aggregate: "aggregations",
  aggregateBatch: "aggregations",
} as const satisfies Record<CorpusEngineReadMethod, "hits" | "aggregations">;

type SearchScoreEngineMethod = keyof typeof SEARCH_SCORE_METHOD_READS;

/** Whether a call of `method` is a search round rather than aggregations. */
export const isSearchScoreSearchRound = (method: SearchScoreEngineMethod) =>
  SEARCH_SCORE_METHOD_READS[method] === "hits";

/** What one engine call asked for, the units the scorecard counts. */
export type SearchScoreEngineCall = {
  method: SearchScoreEngineMethod;
  /** What the request reads for (the scan, the excerpts, the words...). */
  kind: CorpusEngineRequestKind;
  /** The phrasing of the call it belongs to (a country, for `search`). */
  phrasing: number | undefined;
  /** The index asked: one per country and generation. */
  indexId: string;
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
type InstallSearchScoreEngineOptions = {
  groups: ReadonlyMap<string, string | null>;
  /**
   * How long each call takes once admitted. Zero for the scorecard, whose
   * work and depth need no timers; the timing mode sets it.
   */
  delayMs?: number;
  /**
   * A gate each call waits in before it is answered, as the client's own
   * reads wait in the process's engine queue (the spies replace the client
   * methods that hold it). Its lanes and callers are read from the calling
   * search, and each wait is reported to the search like the client's.
   */
  admission?: CorpusSearchAdmissionGate;
  /**
   * Count decisions by the planted words a query names instead of the whole
   * fixture, so few decisions hold every word of a two-word query and the
   * per-word counts are read, as they are on a short real page. A page's
   * words are answered the same way: a decision holds its own topic's.
   */
  countByTopic?: boolean;
  /** Told of each call's wait for a slot, in the calling search's context. */
  onAdmission?: (admission: {
    method: SearchScoreEngineCall["method"];
    waitedMs: number;
    refused: boolean;
  }) => void;
};

/** Long enough that no fixture read gives up waiting for a slot. */
const TIMING_ADMISSION_WAIT_MS = 60_000;

export const installSearchScoreEngine = ({
  groups,
  delayMs = 0,
  admission,
  countByTopic = false,
  onAdmission,
}: InstallSearchScoreEngineOptions) => {
  const engine = getCorpusIndexClient(REQUEST_WORK_MANIFEST.cluster);
  // Without a delay or a gate the answer settles within microtasks, which
  // the depth relies on.
  const served = async <T>(
    method: SearchScoreEngineCall["method"],
    answer: () => T,
    searches = 1,
  ): Promise<T> => {
    if (admission === undefined && delayMs === 0) {
      return await Promise.resolve(answer());
    }
    const admitted =
      admission === undefined
        ? null
        : await admission.acquire({
            waitLimit: AbortSignal.timeout(TIMING_ADMISSION_WAIT_MS),
            maxWaitMs: TIMING_ADMISSION_WAIT_MS,
            signal: undefined,
            searches,
          });
    if (admitted !== null) {
      reportCorpusAdmissionWait(admitted.waitedMs);
      onAdmission?.({
        method,
        waitedMs: admitted.waitedMs,
        refused: admitted.type === "refused",
      });
    }
    if (admitted?.type === "refused") {
      return panic(`A timed engine call was refused: ${admitted.reason}`);
    }
    try {
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      return answer();
    } finally {
      admitted?.release();
    }
  };
  const decisionsIn = (text: string) =>
    countByTopic ? { value: holdersOfEvery(text) } : undefined;
  const aggregationsFor = (query: string, aggs: Record<string, unknown>) => {
    const aggregations = requestWorkAggregations(Object.keys(aggs));
    const decisions = decisionsIn(query);
    return {
      ...aggregations,
      ...(decisions !== undefined && "decisions" in aggregations
        ? { decisions }
        : {}),
      ...(countByTopic && "term_coverage" in aggregations
        ? {
            term_coverage: {
              buckets: answersTo(query).flatMap(({ id }) =>
                query.includes(id) ? [{ key: id, doc_count: 1 }] : [],
              ),
              sum_other_doc_count: 0,
              doc_count_error_upper_bound: 0,
            },
          }
        : {}),
    };
  };
  const calls: SearchScoreEngineCall[] = [];
  const chains = createEngineChains();
  // Every read method is faked: one left out would reach a real endpoint.
  const spies = {
    scoredSearch: spyOn(engine, "scoredSearch").mockImplementation(
      async ({ indexId, query, from, size }) => {
        const text = textOf(query);
        const answers = answersTo(text);
        const chain = chains.start();
        calls.push({
          method: "scoredSearch",
          kind: corpusEngineRequestKindInContext(),
          phrasing: caseLawSearchPhrasingInContext(),
          indexId,
          requestedHits: size,
          startOffset: from,
          orLeaves: orLeavesOf(text),
          aggregations: 0,
          depth: chain.depth,
        });
        const answer = await served("scoredSearch", () =>
          Result.ok({
            numHits: answers.length,
            hits: answers.slice(from, from + size).map((hit, rank) => ({
              fields: hitFieldsOf(hit, groups),
              score: answers.length - from - rank,
            })),
          }),
        );
        chain.settle();
        return answer;
      },
    ),
    search: spyOn(engine, "search").mockImplementation(
      async ({ indexId, query, maxHits, startOffset, snippetFields }) => {
        const answers = answersTo(query);
        const from = startOffset ?? 0;
        const chain = chains.start();
        calls.push({
          method: "search",
          kind: corpusEngineRequestKindInContext(),
          phrasing: caseLawSearchPhrasingInContext(),
          indexId,
          requestedHits: maxHits,
          startOffset: from,
          orLeaves: orLeavesOf(query),
          aggregations: 0,
          depth: chain.depth,
        });
        const hits = answers.slice(from, from + maxHits);
        const answer = await served("search", () =>
          Result.ok({
            numHits: answers.length,
            hits: hits.map((hit) => hitFieldsOf(hit, groups)),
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
    aggregate: spyOn(engine, "aggregate").mockImplementation(
      async ({ indexId, query, aggs }) => {
        const chain = chains.start();
        calls.push({
          method: "aggregate",
          kind: corpusEngineRequestKindInContext(),
          phrasing: caseLawSearchPhrasingInContext(),
          indexId,
          requestedHits: 0,
          startOffset: 0,
          orLeaves: orLeavesOf(query),
          aggregations: Object.keys(aggs).length,
          depth: chain.depth,
        });
        const answer = await served("aggregate", () =>
          Result.ok(aggregationsFor(query, aggs)),
        );
        chain.settle();
        return answer;
      },
    ),
    // One request carrying every aggregation, as the client sends it.
    aggregateBatch: spyOn(engine, "aggregateBatch").mockImplementation(
      async ({ indexId, aggregations }) => {
        const chain = chains.start();
        calls.push({
          method: "aggregateBatch",
          kind: corpusEngineRequestKindInContext(),
          phrasing: caseLawSearchPhrasingInContext(),
          indexId,
          requestedHits: 0,
          startOffset: 0,
          orLeaves: aggregations.reduce(
            (total, { query }) => total + orLeavesOf(query),
            0,
          ),
          aggregations: aggregations.reduce(
            (total, { aggs }) => total + Object.keys(aggs).length,
            0,
          ),
          depth: chain.depth,
        });
        const answers = await served(
          "aggregateBatch",
          () =>
            aggregations.map((aggregation) => ({
              aggregation,
              answer: Result.ok(
                aggregationsFor(aggregation.query, aggregation.aggs),
              ),
            })),
          aggregations.length,
        );
        chain.settle();
        return answers;
      },
    ),
  } satisfies Record<CorpusEngineReadMethod, unknown>;
  return {
    /** The calls made since the last take, which it clears. */
    take: (): SearchScoreEngineCall[] => {
      chains.clear();
      return calls.splice(0);
    },
    restore: () => {
      for (const spy of Object.values(spies)) {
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

/**
 * Requests by what each read for: which output field the engine was asked
 * for, measured rather than estimated.
 */
export const searchScoreRequestsByKind = (
  calls: readonly SearchScoreEngineCall[],
): Partial<Record<CorpusEngineRequestKind, number>> => {
  const counts: Partial<Record<CorpusEngineRequestKind, number>> = {};
  for (const { kind } of calls) {
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
};

/** One call's engine work, as the scorecard compares it. */
export const searchScoreEngineWork = (
  calls: readonly SearchScoreEngineCall[],
): SearchScoreEngineWork => ({
  engineRequests: calls.length,
  engineSearchRounds: calls.filter(({ method }) =>
    isSearchScoreSearchRound(method),
  ).length,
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
