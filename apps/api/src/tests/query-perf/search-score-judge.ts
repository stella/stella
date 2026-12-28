import * as v from "valibot";

import { judgeScore, type ScorePageMove, type ScoreRow } from "./score-judge";

const count = v.pipe(v.number(), v.integer(), v.minValue(0));

/**
 * Work per call, deterministic on the fixture. Postgres pages are shared
 * hit plus read blocks, which do not depend on what the cache holds; the
 * engine counts come from the one client seam every search reaches the
 * engine through.
 */
const workSchema = v.strictObject({
  pgSharedBlocks: count,
  pgStatements: count,
  candidatesHydrated: count,
  /** Candidates the scans offered for ranking, probed or not. */
  candidatesRanked: count,
  /** Candidates whose servability the call learned, by its own read or shared. */
  candidatesProbed: count,
  pageRowsRead: count,
  engineRequests: count,
  engineSearchRounds: count,
  engineAggregations: count,
  engineRequestedHits: count,
  engineMaxStartOffset: count,
  engineOrLeaves: count,
  engineDepth: count,
});

/**
 * Known-answer quality, counted so lower is better like the work: planted
 * answers a call missed in its pages, whether a single identifier failed to
 * rank its decision first, and whether a deep page could not be reached.
 */
const qualitySchema = v.strictObject({
  missedAnswers: count,
  top1Misses: count,
  unreachablePages: count,
});

const SEARCH_SCORE_STAGES = {
  work: v.keyof(workSchema).options,
  quality: v.keyof(qualitySchema).options,
};

const measurementSchema = v.strictObject({
  work: workSchema,
  quality: qualitySchema,
  /** How many planted answers the call has, the recall denominator. */
  answers: count,
  /**
   * The measured page's decision ids, in order: what the caller is given,
   * pinned. A hit carries no score on the wire, so its rank is its place.
   */
  page: v.array(v.string()),
});

export type SearchScoreMeasurement = v.InferOutput<typeof measurementSchema>;

const baselineShapeSchema = v.strictObject({
  ...measurementSchema.entries,
  /**
   * Why the pinned page is what it is, written when a re-anchor changed it
   * on purpose. A later re-anchor that keeps the page keeps the reason.
   */
  reason: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
});

export const searchScoreBaselineSchema = v.strictObject({
  version: v.literal(1),
  shapes: v.record(v.string(), baselineShapeSchema),
});

export type SearchScoreBaseline = v.InferOutput<
  typeof searchScoreBaselineSchema
>;

/** What a reader needs to judge a move: the decision's court and the instance it states. */
export type SearchScoreDecisionFacts = {
  court: string;
  instance: string | null;
};

const rankCell = (rank: number | null) => (rank === null ? "-" : String(rank));

/**
 * One changed page for review: each moved decision with its court and
 * instance, then the whole branch page, the value a re-anchor would pin.
 */
export const searchScorePageMovesTable = ({
  shape,
  moves,
  facts,
  branchPage,
}: {
  shape: string;
  moves: readonly ScorePageMove[];
  facts: ReadonlyMap<string, SearchScoreDecisionFacts>;
  branchPage: readonly string[];
}): string =>
  [
    `Moved on ${shape}:`,
    "| id | base rank | branch rank | court | instance |",
    "|---|---|---|---|---|",
    ...moves.map(({ id, base, branch }) => {
      const fact = facts.get(id);
      return `| ${id} | ${rankCell(base)} | ${rankCell(branch)} | ${fact?.court ?? "?"} | ${fact?.instance ?? ""} |`;
    }),
    `Branch page of ${shape}: ${JSON.stringify(branchPage)}`,
  ].join("\n");

/** The case-law scorecard's cases, judged on its own stages. */
export const judgeSearchScore = (run: {
  measured: ReadonlyMap<string, SearchScoreMeasurement>;
  baseline: SearchScoreBaseline;
}): ScoreRow[] => judgeScore({ ...run, stages: SEARCH_SCORE_STAGES });
