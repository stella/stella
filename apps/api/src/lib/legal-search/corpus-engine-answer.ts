import { maxOf } from "@stll/collections";

import { contextStore } from "@/api/lib/async-context/context-stores";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Which of a search's engine requests a read is, so the time the engine
 * itself reports can be told apart per kind: the scan's rounds, the page's
 * highlight round, the facet aggregations, the page's words, the per-word
 * counts and the coverage re-read. A request no caller names is `other`.
 */
export const CORPUS_ENGINE_REQUEST_KIND = {
  scan: "scan",
  highlight: "highlight",
  facets: "facets",
  pageWords: "pageWords",
  counts: "counts",
  coverage: "coverage",
  other: "other",
} as const;

export type CorpusEngineRequestKind =
  (typeof CORPUS_ENGINE_REQUEST_KIND)[keyof typeof CORPUS_ENGINE_REQUEST_KIND];

/**
 * What the engine says about one request it answered: the time it spent on
 * it (native `elapsed_time_micros`, ES-compatible `took`), the hits it
 * matched, and the splits it searched (the ES-compatible `_shards.total`).
 * Null where the answer does not carry the value.
 *
 * Resolution differs by endpoint: `took` is whole milliseconds, so the time
 * of an ES-compatible answer (facets, page words, counts, coverage, a scored
 * scan) is floored by up to a millisecond, while a native answer's is exact
 * to the microsecond. Only an ES-compatible answer carries a split count.
 */
export type CorpusEngineAnswer = {
  engineMs: number | null;
  numHits: number | null;
  splits: number | null;
};

const nonNegative = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;

/** The engine's own account of one answer, from its response body. */
export const corpusEngineAnswerOf = (response: unknown): CorpusEngineAnswer => {
  if (!isRecord(response)) {
    return { engineMs: null, numHits: null, splits: null };
  }
  const micros = nonNegative(response["elapsed_time_micros"]);
  const hits = response["hits"];
  const total = isRecord(hits) ? hits["total"] : undefined;
  const shards = response["_shards"];
  return {
    engineMs: micros === null ? nonNegative(response["took"]) : micros / 1000,
    numHits:
      nonNegative(response["num_hits"]) ??
      (isRecord(total) ? nonNegative(total["value"]) : null),
    splits: isRecord(shards) ? nonNegative(shards["total"]) : null,
  };
};

const largest = (values: readonly (number | null)[]): number | null => {
  const known = values.filter((value) => value !== null);
  return known.length === 0 ? null : maxOf(known);
};

/**
 * The engine's account of one multi-search request, from the answers to its
 * searches. The engine runs them concurrently, so the request took about as
 * long as its slowest search and opened as many splits as its widest one;
 * the hits are every search's.
 */
export const corpusEngineMultiSearchAnswerOf = (
  answers: readonly CorpusEngineAnswer[],
): CorpusEngineAnswer => {
  const hits = answers
    .map(({ numHits }) => numHits)
    .filter((value) => value !== null);
  return {
    engineMs: largest(answers.map(({ engineMs }) => engineMs)),
    numHits:
      hits.length === 0 ? null : hits.reduce((sum, value) => sum + value, 0),
    splits: largest(answers.map(({ splits }) => splits)),
  };
};

/**
 * One kind's answered requests: how many, and the sum and the largest of the
 * engine time, hits and splits they reported. A request whose answer lacks a
 * value counts in `requests` and adds nothing to that value, so a kind that
 * mixes answers with and without it (`scan`: native rounds carry no split
 * count, scored rounds do) has no mean: `splits / requests` is not one.
 */
type CorpusEngineKindTally = {
  requests: number;
  engineMs: number;
  maxEngineMs: number;
  hits: number;
  maxHits: number;
  splits: number;
  maxSplits: number;
};

export type CorpusEngineTally = Record<
  CorpusEngineRequestKind,
  CorpusEngineKindTally
>;

const emptyKindTally = (): CorpusEngineKindTally => ({
  requests: 0,
  engineMs: 0,
  maxEngineMs: 0,
  hits: 0,
  maxHits: 0,
  splits: 0,
  maxSplits: 0,
});

export const emptyCorpusEngineTally = (): CorpusEngineTally => ({
  scan: emptyKindTally(),
  highlight: emptyKindTally(),
  facets: emptyKindTally(),
  pageWords: emptyKindTally(),
  counts: emptyKindTally(),
  coverage: emptyKindTally(),
  other: emptyKindTally(),
});

const requestKind = contextStore<CorpusEngineRequestKind>(
  "corpus.engine-request-kind",
);
const engineTally = contextStore<CorpusEngineTally>("corpus.engine-tally");

/** Run `fn` with the engine requests it makes counted as `kind`. */
export const runAsCorpusEngineRequest = <T>(
  kind: CorpusEngineRequestKind,
  fn: () => T,
): T => requestKind.run(kind, fn);

/** The kind the current code's engine requests count as. */
export const corpusEngineRequestKindInContext = (): CorpusEngineRequestKind =>
  requestKind.getStore() ?? CORPUS_ENGINE_REQUEST_KIND.other;

/** Run `fn` with the engine's answers to its requests added to `tally`. */
export const runWithCorpusEngineTally = <T>(
  tally: CorpusEngineTally,
  fn: () => T,
): T => engineTally.run(tally, fn);

/** The tally the current code's engine answers are added to, if any. */
export const corpusEngineTallyInContext = (): CorpusEngineTally | undefined =>
  engineTally.getStore();

/** Add one answered request to the tally of the code that made it. */
export const reportCorpusEngineAnswer = (answer: CorpusEngineAnswer): void => {
  const tally = engineTally.getStore();
  if (tally === undefined) {
    return;
  }
  const kind = tally[corpusEngineRequestKindInContext()];
  kind.requests += 1;
  if (answer.engineMs !== null) {
    kind.engineMs += answer.engineMs;
    kind.maxEngineMs = Math.max(kind.maxEngineMs, answer.engineMs);
  }
  if (answer.numHits !== null) {
    kind.hits += answer.numHits;
    kind.maxHits = Math.max(kind.maxHits, answer.numHits);
  }
  if (answer.splits !== null) {
    kind.splits += answer.splits;
    kind.maxSplits = Math.max(kind.maxSplits, answer.splits);
  }
};
