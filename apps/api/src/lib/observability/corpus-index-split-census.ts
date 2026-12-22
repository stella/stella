import { Result } from "better-result";

import { maxOf, pushEach } from "@stll/collections";

import type { Transaction } from "@/api/db/types";
import {
  corpusIndexClusterForGeneration,
  type QuickwitCluster,
} from "@/api/lib/legal-search/corpus-generation-contract";
import {
  type CorpusIndexPublishedSplitCount,
  getCorpusIndexClient,
  readCorpusIndexSearchBaseUrl,
} from "@/api/lib/legal-search/corpus-index-client";
import { readServedCorpusIndexGenerationsTx } from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import { tryCorpusIndexGeneration } from "@/api/lib/legal-search/index-naming";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/**
 * Hourly record of how many published splits each served corpus index holds.
 *
 * Merges happen only between splits of one node id, so an index can collect
 * hundreds of tiny splits while its document count and size look healthy, and
 * every search then opens all of them. The record carries the highest count
 * as a single number so one metric and one alarm cover every served index;
 * `splitsByIndex` says which one it was.
 */
type ServedGeneration = { generation: string; cluster: QuickwitCluster };

/**
 * One budget for the whole census: each index read keeps its own timeout,
 * but several slow indexes must not hold the scheduler runner for minutes.
 */
const SPLIT_CENSUS_DEADLINE_MS = 60_000;

const SPLIT_CENSUS_SINK = failureSink({
  event: "corpus_index.split_census_failed",
  expected: [],
});

export const readServedGenerationsForCensusTx = async (
  tx: Transaction,
): Promise<ServedGeneration[]> => {
  const [caseLaw, legislation] = await Promise.all([
    readServedCorpusIndexGenerationsTx(tx, "case_law"),
    readServedCorpusIndexGenerationsTx(tx, "legislation"),
  ]);
  const reads = [
    { family: "case_law", served: caseLaw },
    { family: "legislation", served: legislation },
  ] as const;
  return reads.flatMap(({ family, served }) => {
    // A family with nothing served has nothing to count.
    if (Result.isError(served)) {
      return [];
    }
    const { serving, flipped } = served.value;
    return [
      ...new Set([
        serving.generation,
        ...flipped.map(([, generation]) => generation),
      ]),
    ].map((generation) => ({
      generation,
      cluster: corpusIndexClusterForGeneration(family, generation),
    }));
  });
};

export const splitCensusAttributes = (
  counts: readonly CorpusIndexPublishedSplitCount[],
) => ({
  maxPublishedSplits: maxOf([
    0,
    ...counts.map(({ publishedSplits }) => publishedSplits),
  ]),
  servingIndexes: counts.length,
  splitsByIndex: counts
    .map(({ indexId, publishedSplits }) => `${indexId}=${publishedSplits}`)
    .join(","),
});

/** Telemetry only: a failed read is logged and never fails the report. */
export const reportCorpusIndexSplitCensus = async (
  generations: readonly ServedGeneration[],
): Promise<void> => {
  const signal = AbortSignal.timeout(SPLIT_CENSUS_DEADLINE_MS);
  const servedByCluster = new Map<QuickwitCluster, Set<string>>();
  for (const { cluster, generation } of generations) {
    const served = servedByCluster.get(cluster) ?? new Set<string>();
    served.add(generation);
    servedByCluster.set(cluster, served);
  }
  const counts: CorpusIndexPublishedSplitCount[] = [];
  for (const [cluster, served] of servedByCluster) {
    // A deployment without a corpus index has no splits to count.
    if (readCorpusIndexSearchBaseUrl(cluster) === null) {
      continue;
    }
    const read = await getCorpusIndexClient(cluster).readPublishedSplitCounts({
      includes: (indexId) => {
        const generation = tryCorpusIndexGeneration(indexId);
        return generation !== null && served.has(generation);
      },
      observer: "unobserved",
      signal,
    });
    if (Result.isError(read)) {
      observeFailure(read.error, { sink: SPLIT_CENSUS_SINK });
      return;
    }
    pushEach(counts, read.value);
  }
  if (counts.length > 0) {
    logger.info("corpus_index.split_census", splitCensusAttributes(counts));
  }
};

/** Telemetry only: a census failure is observed and never fails its caller. */
export const observeSplitCensusFailure = (error: unknown): void => {
  observeFailure(error, { sink: SPLIT_CENSUS_SINK });
};
