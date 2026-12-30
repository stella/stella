/**
 * The verdicts every search scorecard shares: a measured case against its
 * committed baseline, and the same case at two fixture sizes. A scorecard names its own work and quality stages and
 * keeps its own cases; how a count, a page and a missing case are judged, and
 * the table that reports them, are the same for all.
 */

/** One case's counts per stage, lower is better, and the page it returned. */
type ScoredCase<Work extends string, Quality extends string> = {
  work: Readonly<Record<Work, number>>;
  quality: Readonly<Record<Quality, number>>;
  /** The returned ids, in order. */
  page: readonly string[];
};

/**
 * A result this much better than its baseline fails until the baseline is
 * lowered, so a win is written down and cannot be spent later unreviewed.
 */
const SCORE_LOCK_IN_RATIO = 0.95;

/** Rank-biased overlap's persistence: the first ten ranks carry about 65 % of it. */
const RBO_PERSISTENCE = 0.9;

export const SCORE_VERDICT = {
  ok: "ok",
  rose: "FAIL rose",
  grew: "FAIL grows with the fixture",
  lockIn: "FAIL lower baseline",
  improved: "improved",
  noBaseline: "FAIL no baseline",
  staleBaseline: "FAIL stale baseline",
  resultsChanged: "FAIL results changed",
} as const;

type ScoreVerdict = (typeof SCORE_VERDICT)[keyof typeof SCORE_VERDICT];

export type ScoreRow = {
  shape: string;
  /** A work or quality stage of the scorecard, `results` or `shape`. */
  stage: string;
  base: number | null;
  branch: number | null;
  verdict: ScoreVerdict;
};

const FAILING: ReadonlySet<ScoreVerdict> = new Set([
  SCORE_VERDICT.rose,
  SCORE_VERDICT.grew,
  SCORE_VERDICT.lockIn,
  SCORE_VERDICT.noBaseline,
  SCORE_VERDICT.staleBaseline,
  SCORE_VERDICT.resultsChanged,
]);

export const isFailingRow = ({ verdict }: ScoreRow) => FAILING.has(verdict);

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

const stageVerdict = (base: number, branch: number): ScoreVerdict => {
  if (branch > base) {
    return SCORE_VERDICT.rose;
  }
  if (branch < base * SCORE_LOCK_IN_RATIO) {
    return SCORE_VERDICT.lockIn;
  }
  return branch < base ? SCORE_VERDICT.improved : SCORE_VERDICT.ok;
};

export const samePage = (base: readonly string[], branch: readonly string[]) =>
  base.length === branch.length &&
  base.every((id, rank) => branch[rank] === id);

/** A result whose place differs between two pages: its 1-based rank in each, null where absent. */
export type ScorePageMove = {
  id: string;
  base: number | null;
  branch: number | null;
};

const rankOn = (page: readonly string[], id: string) => {
  const index = page.indexOf(id);
  return index === -1 ? null : index + 1;
};

/**
 * Every result of either page whose rank differs between them, in the
 * branch page's order, then those only the base page holds: what a reader
 * checks before a changed page is re-anchored.
 */
export const scorePageMoves = (
  base: readonly string[],
  branch: readonly string[],
): ScorePageMove[] =>
  [...new Set([...branch, ...base])]
    .map((id) => ({ id, base: rankOn(base, id), branch: rankOn(branch, id) }))
    .filter((move) => move.base !== move.branch);

/**
 * Every shape and stage against the baseline. Pass or fail is lexicographic,
 * never a weighted sum: the rows are ordered quality first, then work, then
 * results, and any failing row fails the score. No stage has a tolerance:
 * every count is deterministic on the fixture. The results are pinned: a page
 * whose ids or order differ from the baseline's fails, a better ranking too,
 * until the baseline is rewritten with the reason; the row's value is the
 * rank-biased overlap, so the size of the change shows.
 */
export const judgeScore = <Work extends string, Quality extends string>({
  measured,
  baseline,
  stages,
}: {
  measured: ReadonlyMap<string, ScoredCase<Work, Quality>>;
  baseline: {
    shapes: Readonly<Record<string, ScoredCase<Work, Quality>>>;
  };
  stages: { work: readonly Work[]; quality: readonly Quality[] };
}): ScoreRow[] => {
  const quality: ScoreRow[] = [];
  const work: ScoreRow[] = [];
  const results: ScoreRow[] = [];
  for (const [shape, branch] of measured) {
    const base = baseline.shapes[shape];
    if (base === undefined) {
      quality.push({
        shape,
        stage: "shape",
        base: null,
        branch: null,
        verdict: SCORE_VERDICT.noBaseline,
      });
      continue;
    }
    for (const stage of stages.quality) {
      quality.push({
        shape,
        stage,
        base: base.quality[stage],
        branch: branch.quality[stage],
        verdict: stageVerdict(base.quality[stage], branch.quality[stage]),
      });
    }
    for (const stage of stages.work) {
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
        ? SCORE_VERDICT.ok
        : SCORE_VERDICT.resultsChanged,
    });
  }
  for (const shape of Object.keys(baseline.shapes)) {
    if (!measured.has(shape)) {
      quality.push({
        shape,
        stage: "shape",
        base: null,
        branch: null,
        verdict: SCORE_VERDICT.staleBaseline,
      });
    }
  }
  return [...quality, ...work, ...results];
};

/** One case's work on a small fixture and on one larger in a single dimension. */
export type ScorePair<Work extends string> = {
  shape: string;
  /** What the larger fixture has more of, named in the row's stage. */
  dimension: string;
  small: Readonly<Record<Work, number>>;
  large: Readonly<Record<Work, number>>;
  /** The most the large count may be of the small one, per stage. */
  maxRatio: Readonly<Record<Work, number>>;
};

/**
 * A growth known to be over its limit, with who brings it down. A `ratio` may
 * only shrink. `most` bounds the larger count itself, for a fixture that pull
 * requests do not measure: a call made cheaper on the small fixture alone
 * raises its ratio, and nobody would see that before it merged.
 */
export type ScoreGrowthOverLimit =
  { ratio: number; owner: string } | { most: number; owner: string };

/** Up to 1 % more passes: plans differ by a few pages between runs of the same code. */
const SCORE_MOST_SLACK = 1.01;

export const scoreGrowthKey = ({
  shape,
  dimension,
  stage,
}: {
  shape: string;
  dimension: string;
  stage: string;
}) => `${shape}#${stage}@${dimension}`;

/**
 * Two decimals, rounded up: a growth just over its limit must not round into
 * it. The subtracted sliver keeps 1.1 from becoming 1.11 in binary fractions.
 */
const roundRatio = (ratio: number) => Math.ceil(ratio * 100 - 1e-9) / 100;

const growthVerdict = ({
  ratio,
  large,
  limit,
  recorded,
}: {
  ratio: number;
  large: number;
  limit: number;
  recorded: ScoreGrowthOverLimit | undefined;
}): ScoreVerdict => {
  if (recorded === undefined) {
    return ratio > limit ? SCORE_VERDICT.grew : SCORE_VERDICT.ok;
  }
  // Back within its limit: the record is what has to go.
  if (ratio <= limit) {
    return SCORE_VERDICT.staleBaseline;
  }
  if ("ratio" in recorded) {
    return stageVerdict(recorded.ratio, ratio);
  }
  if (large > recorded.most * SCORE_MOST_SLACK) {
    return SCORE_VERDICT.rose;
  }
  return large < recorded.most ? SCORE_VERDICT.improved : SCORE_VERDICT.ok;
};

/**
 * How work grows between two sizes, whatever it costs at either. A count that
 * passes its limit fails, unless it is recorded as over it; a recorded growth
 * follows the baseline's rules: it may not rise, and a fall is written down.
 * One recorded as `most` may rise by `SCORE_MOST_SLACK`; its fall is only
 * reported, so lower it by hand after a call gets cheaper.
 * A stage's `smallestCount` stands in for a smaller count, so a handful of reads
 * does not read as growth.
 */
export const judgeScoreGrowth = <Work extends string>({
  pairs,
  stages,
  overLimit,
  smallestCount,
}: {
  pairs: readonly ScorePair<Work>[];
  stages: readonly Work[];
  overLimit: Readonly<Record<string, ScoreGrowthOverLimit>>;
  smallestCount: Readonly<Record<Work, number>>;
}): ScoreRow[] => {
  const rows: ScoreRow[] = [];
  const judged = new Set<string>();
  for (const { shape, dimension, small, large, maxRatio } of pairs) {
    for (const stage of stages) {
      const key = scoreGrowthKey({ shape, dimension, stage });
      judged.add(key);
      const ratio = roundRatio(
        large[stage] / Math.max(small[stage], smallestCount[stage]),
      );
      const limit = maxRatio[stage];
      const recorded = overLimit[key];
      rows.push({
        shape,
        stage: `${stage}@${dimension}`,
        ...(recorded !== undefined && "most" in recorded
          ? { base: recorded.most, branch: large[stage] }
          : { base: recorded?.ratio ?? limit, branch: ratio }),
        verdict: growthVerdict({
          ratio,
          large: large[stage],
          limit,
          recorded,
        }),
      });
    }
  }
  for (const [key, recorded] of Object.entries(overLimit)) {
    if (!judged.has(key)) {
      rows.push({
        shape: key,
        stage: "shape",
        base: "ratio" in recorded ? recorded.ratio : recorded.most,
        branch: null,
        verdict: SCORE_VERDICT.staleBaseline,
      });
    }
  }
  return rows;
};

const cell = (value: number | null) => (value === null ? "" : String(value));

const deltaOf = ({ base, branch }: ScoreRow) =>
  base === null || branch === null
    ? ""
    : `${branch - base > 0 ? "+" : ""}${String(Math.round((branch - base) * 1000) / 1000)}`;

/**
 * The table a reader compares: every row that is not plain `ok`, so a run
 * that changed nothing prints a header and a count.
 */
export const scoreTable = (rows: readonly ScoreRow[]): string => {
  const shown = rows.filter(({ verdict }) => verdict !== SCORE_VERDICT.ok);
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
