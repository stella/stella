/**
 * Word-shingle overlap between an extracted article body and its gold text,
 * the measure public article-extraction benchmarks report: both texts become
 * runs of word characters, each overlapping window of four words is a
 * shingle, and true and false positives are counted over shingle multisets.
 * Each page's counts are normalized to sum to one so long pages do not
 * outweigh short ones; precision and recall are means over pages, and F1 is
 * taken from those means.
 */

const SHINGLE_WORDS = 4;
const WORD = /[\p{L}\p{N}_]+/gu;

export type ShingleCounts = {
  truePositive: number;
  falsePositive: number;
  falseNegative: number;
};

const shingles = (text: string): Map<string, number> => {
  const words = text.match(WORD) ?? [];
  const counts = new Map<string, number>();
  const last = Math.max(1, words.length - SHINGLE_WORDS + 1);
  for (let start = 0; start < last; start += 1) {
    const window = words.slice(start, start + SHINGLE_WORDS);
    if (window.length === 0) {
      continue;
    }
    const key = window.join("\u0000");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
};

export const shingleCounts = (
  gold: string,
  predicted: string,
): ShingleCounts => {
  const goldShingles = shingles(gold);
  const predictedShingles = shingles(predicted);
  let truePositive = 0;
  let falsePositive = 0;
  let falseNegative = 0;
  for (const key of new Set([
    ...goldShingles.keys(),
    ...predictedShingles.keys(),
  ])) {
    const goldCount = goldShingles.get(key) ?? 0;
    const predictedCount = predictedShingles.get(key) ?? 0;
    truePositive += Math.min(goldCount, predictedCount);
    falsePositive += Math.max(0, predictedCount - goldCount);
    falseNegative += Math.max(0, goldCount - predictedCount);
  }
  const total = truePositive + falsePositive + falseNegative;
  return total === 0
    ? { truePositive, falsePositive, falseNegative }
    : {
        truePositive: truePositive / total,
        falsePositive: falsePositive / total,
        falseNegative: falseNegative / total,
      };
};

const precisionOf = ({
  truePositive,
  falsePositive,
  falseNegative,
}: ShingleCounts): number => {
  if (falsePositive === 0 && falseNegative === 0) {
    return 1;
  }
  return truePositive === 0 && falsePositive === 0
    ? 0
    : truePositive / (truePositive + falsePositive);
};

const recallOf = ({
  truePositive,
  falsePositive,
  falseNegative,
}: ShingleCounts): number => {
  if (falsePositive === 0 && falseNegative === 0) {
    return 1;
  }
  return truePositive === 0 && falseNegative === 0
    ? 0
    : truePositive / (truePositive + falseNegative);
};

const mean = (values: readonly number[]): number =>
  values.length === 0
    ? 0
    : values.reduce((sum, value) => sum + value, 0) / values.length;

export type ExtractionScore = {
  f1: number;
  precision: number;
  recall: number;
};

export const scorePages = (
  pages: readonly ShingleCounts[],
): ExtractionScore => {
  const precision = mean(
    pages
      .filter((page) => page.truePositive + page.falsePositive > 0)
      .map(precisionOf),
  );
  const recall = mean(
    pages
      .filter((page) => page.truePositive + page.falseNegative > 0)
      .map(recallOf),
  );
  const f1 =
    precision + recall === 0
      ? 0
      : (2 * precision * recall) / (precision + recall);
  return { f1, precision, recall };
};

/** One page's own F1, for ranking the pages an extractor does worst on. */
export const pageF1 = (page: ShingleCounts): number => {
  const precision = precisionOf(page);
  const recall = recallOf(page);
  return precision + recall === 0
    ? 0
    : (2 * precision * recall) / (precision + recall);
};

/** Markdown link destinations are addresses, not article words. */
export const withoutLinkDestinations = (markdown: string): string =>
  markdown.replace(/\]\((?:<[^>\n]*>|[^)\s]*)\)/gu, "]");

/** The value at a quantile of ascending `sorted`, by nearest rank. */
export const quantile = (sorted: readonly number[], q: number): number =>
  sorted.at(Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)) ?? 0;
