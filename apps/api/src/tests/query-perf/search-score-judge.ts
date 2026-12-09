import * as v from "valibot";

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

const SEARCH_SCORE_WORK_STAGES = v.keyof(workSchema).options;
const SEARCH_SCORE_QUALITY_STAGES = v.keyof(qualitySchema).options;

type ScoreStage =
  | (typeof SEARCH_SCORE_WORK_STAGES)[number]
  | (typeof SEARCH_SCORE_QUALITY_STAGES)[number];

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

/**
 * A result this much better than its baseline fails until the baseline is
 * lowered, so a win is written down and cannot be spent later unreviewed.
 */
const SEARCH_SCORE_LOCK_IN_RATIO = 0.95;

/** Rank-biased overlap's persistence: the first ten ranks carry about 65 % of it. */
const RBO_PERSISTENCE = 0.9;

export const SEARCH_SCORE_VERDICT = {
  ok: "ok",
  rose: "FAIL rose",
  lockIn: "FAIL lower baseline",
  improved: "improved",
  noBaseline: "FAIL no baseline",
  staleBaseline: "FAIL stale baseline",
  resultsChanged: "FAIL results changed",
} as const;

type SearchScoreVerdict =
  (typeof SEARCH_SCORE_VERDICT)[keyof typeof SEARCH_SCORE_VERDICT];

export type SearchScoreRow = {
  shape: string;
  stage: ScoreStage | "results" | "shape";
  base: number | null;
  branch: number | null;
  verdict: SearchScoreVerdict;
};

const FAILING: ReadonlySet<SearchScoreVerdict> = new Set([
  SEARCH_SCORE_VERDICT.rose,
  SEARCH_SCORE_VERDICT.lockIn,
  SEARCH_SCORE_VERDICT.noBaseline,
  SEARCH_SCORE_VERDICT.staleBaseline,
  SEARCH_SCORE_VERDICT.resultsChanged,
]);

export const isFailingRow = ({ verdict }: SearchScoreRow) =>
  FAILING.has(verdict);

/**
 * Rank-biased overlap of two rankings, extrapolated to their common depth
 * (Webber, Moffat and Zobel 2010). Chosen over Jaccard because it weighs the
 * top of a ranking most and sees an order change inside an unchanged set,
 * which is the change a reader of a result page notices.
 */
export const rankBiasedOverlap = (
  left: readonly string[],
  right: readonly string[],
): number => {
  const depth = Math.min(left.length, right.length);
  if (depth === 0) {
    return left.length === right.length ? 1 : 0;
  }
  const p = RBO_PERSISTENCE;
  const seenLeft = new Set<string>();
  const seenRight = new Set<string>();
  let overlap = 0;
  let sum = 0;
  for (let d = 1; d <= depth; d += 1) {
    const l = left[d - 1];
    const r = right[d - 1];
    if (l !== undefined && l === r) {
      overlap += 1;
    } else {
      if (l !== undefined && seenRight.has(l)) {
        overlap += 1;
      }
      if (r !== undefined && seenLeft.has(r)) {
        overlap += 1;
      }
    }
    if (l !== undefined) {
      seenLeft.add(l);
    }
    if (r !== undefined) {
      seenRight.add(r);
    }
    sum += (overlap / d) * p ** d;
  }
  return (overlap / depth) * p ** depth + ((1 - p) / p) * sum;
};

const stageVerdict = (base: number, branch: number): SearchScoreVerdict => {
  if (branch > base) {
    return SEARCH_SCORE_VERDICT.rose;
  }
  if (branch < base * SEARCH_SCORE_LOCK_IN_RATIO) {
    return SEARCH_SCORE_VERDICT.lockIn;
  }
  return branch < base
    ? SEARCH_SCORE_VERDICT.improved
    : SEARCH_SCORE_VERDICT.ok;
};

export const samePage = (base: readonly string[], branch: readonly string[]) =>
  base.length === branch.length &&
  base.every((id, rank) => branch[rank] === id);

/** A decision whose place differs between two pages: its 1-based rank in each, null where absent. */
export type SearchScorePageMove = {
  id: string;
  base: number | null;
  branch: number | null;
};

const rankOn = (page: readonly string[], id: string) => {
  const index = page.indexOf(id);
  return index === -1 ? null : index + 1;
};

/**
 * Every decision of either page whose rank differs between them, in the
 * branch page's order, then those only the base page holds: what a reader
 * checks before a changed page is re-anchored.
 */
export const searchScorePageMoves = (
  base: readonly string[],
  branch: readonly string[],
): SearchScorePageMove[] =>
  [...new Set([...branch, ...base])]
    .map((id) => ({ id, base: rankOn(base, id), branch: rankOn(branch, id) }))
    .filter((move) => move.base !== move.branch);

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
  moves: readonly SearchScorePageMove[];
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

/**
 * Every shape and stage against the baseline. Pass or fail is lexicographic,
 * never a weighted sum: the rows are ordered quality first, then work, then
 * results, and any failing row fails the score. No stage has a tolerance:
 * every count is deterministic on the fixture. The results are pinned: a page
 * whose ids or order differ from the baseline's fails, a better ranking too,
 * until the baseline is rewritten with the reason; the row's value is the
 * rank-biased overlap, so the size of the change shows.
 */
export const judgeSearchScore = ({
  measured,
  baseline,
}: {
  measured: ReadonlyMap<string, SearchScoreMeasurement>;
  baseline: SearchScoreBaseline;
}): SearchScoreRow[] => {
  const quality: SearchScoreRow[] = [];
  const work: SearchScoreRow[] = [];
  const results: SearchScoreRow[] = [];
  for (const [shape, branch] of measured) {
    const base = baseline.shapes[shape];
    if (base === undefined) {
      quality.push({
        shape,
        stage: "shape",
        base: null,
        branch: null,
        verdict: SEARCH_SCORE_VERDICT.noBaseline,
      });
      continue;
    }
    for (const stage of SEARCH_SCORE_QUALITY_STAGES) {
      quality.push({
        shape,
        stage,
        base: base.quality[stage],
        branch: branch.quality[stage],
        verdict: stageVerdict(base.quality[stage], branch.quality[stage]),
      });
    }
    for (const stage of SEARCH_SCORE_WORK_STAGES) {
      work.push({
        shape,
        stage,
        base: base.work[stage],
        branch: branch.work[stage],
        verdict: stageVerdict(base.work[stage], branch.work[stage]),
      });
    }
    results.push({
      shape,
      stage: "results",
      base: 1,
      branch:
        Math.round(rankBiasedOverlap(base.page, branch.page) * 1000) / 1000,
      verdict: samePage(base.page, branch.page)
        ? SEARCH_SCORE_VERDICT.ok
        : SEARCH_SCORE_VERDICT.resultsChanged,
    });
  }
  for (const shape of Object.keys(baseline.shapes)) {
    if (!measured.has(shape)) {
      quality.push({
        shape,
        stage: "shape",
        base: null,
        branch: null,
        verdict: SEARCH_SCORE_VERDICT.staleBaseline,
      });
    }
  }
  return [...quality, ...work, ...results];
};

const cell = (value: number | null) => (value === null ? "" : String(value));

const deltaOf = ({ base, branch }: SearchScoreRow) =>
  base === null || branch === null
    ? ""
    : `${branch - base > 0 ? "+" : ""}${String(Math.round((branch - base) * 1000) / 1000)}`;

/**
 * The table a reader compares: every row that is not plain `ok`, so a run
 * that changed nothing prints a header and a count.
 */
export const searchScoreTable = (rows: readonly SearchScoreRow[]): string => {
  const shown = rows.filter(
    ({ verdict }) => verdict !== SEARCH_SCORE_VERDICT.ok,
  );
  return [
    "| shape | stage | base | branch | delta | verdict |",
    "|---|---|---|---|---|---|",
    ...shown.map(
      (row) =>
        `| ${row.shape} | ${row.stage} | ${cell(row.base)} | ${cell(row.branch)} | ${deltaOf(row)} | ${row.verdict} |`,
    ),
    "",
    `${String(rows.length - shown.length)} of ${String(rows.length)} rows unchanged.`,
  ].join("\n");
};
