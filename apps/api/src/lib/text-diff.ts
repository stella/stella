/**
 * Two-pass diff between two plain-text document versions, rendered as
 * compact segments for version-history UIs and as unified-diff text
 * for AI change summaries. The first pass diffs line-by-line; the
 * second pass zips adjacent removed/added lines by index and word-diffs
 * each pair into a single "changed" paragraph of inline same/del/ins
 * runs, the granularity lawyers know from track changes. Long unchanged
 * runs are collapsed to a couple of context lines around each change so
 * responses stay bounded even for large documents.
 */

import { panic } from "better-result";

export type VersionDiffRun = {
  kind: "same" | "del" | "ins";
  text: string;
};

export type VersionDiffSegment =
  | { kind: "added" | "removed" | "unchanged" | "gap"; text: string }
  | { kind: "changed"; runs: VersionDiffRun[] };

/** Unchanged lines kept on each side of a change. */
const CONTEXT_LINES = 2;
/** Per-segment text cap; pathological single segments get truncated. */
const MAX_SEGMENT_CHARS = 10_000;
/** Total response cap across all segments. */
const MAX_TOTAL_CHARS = 60_000;

const TRUNCATION_SUFFIX = "\n…";

const toLines = (text: string): string[] =>
  text.length === 0 ? [] : text.split("\n");

const clampSegmentText = (text: string): string =>
  text.length > MAX_SEGMENT_CHARS
    ? text.slice(0, MAX_SEGMENT_CHARS) + TRUNCATION_SUFFIX
    : text;

const segmentLength = (segment: VersionDiffSegment): number => {
  if (segment.kind === "changed") {
    let length = 0;
    for (const run of segment.runs) {
      length += run.text.length;
    }
    return length;
  }
  return segment.text.length;
};

const toRunKind = (part: {
  added: boolean;
  removed: boolean;
}): VersionDiffRun["kind"] => {
  if (part.added) {
    return "ins";
  }
  if (part.removed) {
    return "del";
  }
  return "same";
};

const MAX_SIMILARITY_ALIGN_LINES = 64;
const MAX_SIMILARITY_ALIGN_CHARS = MAX_TOTAL_CHARS;
const MIN_PAIR_SIMILARITY = 0.35;

type TokenBag = {
  readonly counts: ReadonlyMap<string, number>;
  readonly total: number;
};

const tokenizeForSimilarity = (line: string): TokenBag => {
  const counts = new Map<string, number>();
  let total = 0;
  for (const match of line.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = match[0];
    counts.set(token, (counts.get(token) ?? 0) + 1);
    total += 1;
  }
  return { counts, total };
};

const tokenDiceSimilarity = (left: TokenBag, right: TokenBag): number => {
  if (left.total === 0 || right.total === 0) {
    return 0;
  }
  const [smaller, larger] =
    left.counts.size <= right.counts.size
      ? [left.counts, right.counts]
      : [right.counts, left.counts];
  let overlap = 0;
  for (const [token, count] of smaller.entries()) {
    const other = larger.get(token);
    if (other !== undefined) {
      overlap += Math.min(count, other);
    }
  }
  return (2 * overlap) / (left.total + right.total);
};

type AlignedPair = { readonly oldIndex: number; readonly newIndex: number };
type AlignChoice = "skip-old" | "skip-new" | "match";

const totalLineChars = (lines: readonly string[]): number => {
  let total = 0;
  for (const line of lines) {
    total += line.length;
  }
  return total;
};

/**
 * Find the maximum-similarity order-preserving pairing between removed and
 * added lines via bounded dynamic programming. Pairs below MIN_PAIR_SIMILARITY
 * stay unpaired so inserted paragraphs do not get word-diffed against
 * unrelated edited paragraphs; equal-score ties prefer the earliest match.
 */
const alignSimilarLines = (
  oldLines: readonly string[],
  newLines: readonly string[],
  isOver: () => boolean,
): AlignedPair[] => {
  const rows = oldLines.length;
  const cols = newLines.length;
  const newTokens: TokenBag[] = [];
  for (const line of newLines) {
    newTokens.push(tokenizeForSimilarity(line));
  }

  // Traceback reads only the choices. Each score depends on the row below
  // and the cell to the right, with a permanent zero at the right edge.
  let rowScores = new Float64Array(cols + 1);
  let nextRowScores = new Float64Array(cols + 1);
  const choice: AlignChoice[][] = Array.from({ length: rows + 1 }, () =>
    Array.from({ length: cols + 1 }, (): AlignChoice => "skip-old"),
  );

  for (let i = rows - 1; i >= 0; i -= 1) {
    if (isOver()) {
      return [];
    }
    const oldTokenBag = tokenizeForSimilarity(
      oldLines[i] ?? panic("Missing old line during diff alignment"),
    );
    const rowChoice =
      choice[i] ?? panic("Missing choice row during diff alignment");
    for (let j = cols - 1; j >= 0; j -= 1) {
      const skipOld = nextRowScores[j] ?? 0;
      const skipNew = rowScores[j + 1] ?? 0;
      let best = skipOld;
      let picked: AlignChoice = "skip-old";
      if (skipNew > best) {
        best = skipNew;
        picked = "skip-new";
      }
      const newTokenBag =
        newTokens[j] ?? panic("Missing new token bag during diff alignment");
      const sim = tokenDiceSimilarity(oldTokenBag, newTokenBag);
      if (sim >= MIN_PAIR_SIMILARITY) {
        const matchScore = sim + (nextRowScores[j + 1] ?? 0);
        if (matchScore >= best) {
          best = matchScore;
          picked = "match";
        }
      }
      rowScores[j] = best;
      rowChoice[j] = picked;
    }
    const previous = nextRowScores;
    nextRowScores = rowScores;
    rowScores = previous;
  }

  const pairs: AlignedPair[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    const picked =
      choice[i]?.[j] ?? panic("Missing choice entry during diff traceback");
    switch (picked) {
      case "match":
        pairs.push({ oldIndex: i, newIndex: j });
        i += 1;
        j += 1;
        break;
      case "skip-new":
        j += 1;
        break;
      case "skip-old":
        i += 1;
        break;
      default:
        picked satisfies never;
        panic("Unhandled diff alignment choice");
    }
  }
  return pairs;
};

/** How far down a long block a line looks for the one it became. */
const NEARBY_LINES = 24;

/**
 * Order-preserving pairing for blocks too long for `alignSimilarLines`: each
 * old line takes the most similar new line among the next few. Linear in the
 * block, so a rewritten chapter costs no more per line than a short one.
 */
const alignNearbyLines = (
  oldLines: readonly string[],
  newLines: readonly string[],
  isOver: () => boolean,
): AlignedPair[] => {
  const newTokens = newLines.map(tokenizeForSimilarity);
  const pairs: AlignedPair[] = [];
  let from = 0;
  for (const [oldIndex, line] of oldLines.entries()) {
    if (isOver()) {
      return pairs;
    }
    const tokens = tokenizeForSimilarity(line);
    let best = { similarity: MIN_PAIR_SIMILARITY, newIndex: -1 };
    const to = Math.min(newLines.length, from + NEARBY_LINES);
    for (let newIndex = from; newIndex < to; newIndex += 1) {
      const similarity = tokenDiceSimilarity(
        tokens,
        newTokens[newIndex] ?? panic("Missing new line during diff alignment"),
      );
      if (similarity > best.similarity) {
        best = { similarity, newIndex };
      }
    }
    if (best.newIndex >= 0) {
      pairs.push({ oldIndex, newIndex: best.newIndex });
      from = best.newIndex + 1;
    }
  }
  return pairs;
};

export const buildWordDiffRuns = (
  oldLine: string,
  newLine: string,
): VersionDiffRun[] =>
  Bun.diff.words(oldLine, newLine).map((part) => ({
    kind: toRunKind(part),
    text: part.value,
  }));

/**
 * Diff two texts line-by-line, then word-by-word within changed line
 * pairs. Returns an empty array when nothing changed; otherwise
 * returns segments interleaved with trimmed unchanged context:
 * "changed" merges an edited line pair into inline same/del/ins runs,
 * "added"/"removed" carry whole inserted/deleted lines, and "gap"
 * marks elided unchanged lines.
 */
export const buildLineDiffSegments = (
  prevText: string,
  nextText: string,
  /** `whole` keeps every unchanged line and cuts nothing off. */
  scope: "excerpt" | "whole" = "excerpt",
  /** Once true, the comparison stops where it is; its answer is then
   *  incomplete, and the caller must refuse it. */
  isOver: () => boolean = () => false,
): VersionDiffSegment[] => {
  const maxTotalChars =
    scope === "whole" ? Number.POSITIVE_INFINITY : MAX_TOTAL_CHARS;
  if (prevText === nextText) {
    return [];
  }
  const changes = Bun.diff.arrays(toLines(prevText), toLines(nextText));
  const hasChanges = changes.some((c) => c.added || c.removed);
  if (!hasChanges) {
    return [];
  }

  const segments: VersionDiffSegment[] = [];
  let totalChars = 0;

  const push = (segment: VersionDiffSegment): void => {
    if (totalChars >= maxTotalChars) {
      const last = segments.at(-1);
      if (last?.kind !== "gap") {
        segments.push({ kind: "gap", text: "" });
      }
      return;
    }
    // "changed" segments are bounded by construction (a pair only gets
    // word-diffed when its combined length fits the per-segment cap).
    const bounded: VersionDiffSegment =
      segment.kind === "changed" || scope === "whole"
        ? segment
        : { kind: segment.kind, text: clampSegmentText(segment.text) };
    totalChars += segmentLength(bounded);
    segments.push(bounded);
  };

  const pushLineSlice = (
    kind: "removed" | "added",
    lines: readonly string[],
  ): void => {
    let chunk: string[] = [];
    let chunkLen = 0;
    for (const line of lines) {
      const addedLen = chunk.length === 0 ? line.length : line.length + 1;
      if (chunk.length > 0 && chunkLen + addedLen > MAX_SEGMENT_CHARS) {
        push({ kind, text: chunk.join("\n") });
        chunk = [line];
        chunkLen = line.length;
      } else {
        chunk.push(line);
        chunkLen += addedLen;
      }
    }
    if (chunk.length > 0) {
      push({ kind, text: chunk.join("\n") });
    }
  };

  const pushWordDiffPair = (oldLine: string, newLine: string): void => {
    if (oldLine.length + newLine.length > MAX_SEGMENT_CHARS) {
      push({ kind: "removed", text: oldLine });
      push({ kind: "added", text: newLine });
      return;
    }
    push({
      kind: "changed",
      runs: buildWordDiffRuns(oldLine, newLine),
    });
  };

  /** Align a removed run with the added run that follows it: similar lines
   *  merge into word-level "changed" segments in document order; inserted or
   *  deleted lines around them stay plain removed/added. */
  const pushChangedPairs = (oldLines: string[], newLines: string[]): void => {
    if (oldLines.length === 1 && newLines.length === 1) {
      pushWordDiffPair(oldLines[0] ?? "", newLines[0] ?? "");
      return;
    }
    const isLong =
      oldLines.length > MAX_SIMILARITY_ALIGN_LINES ||
      newLines.length > MAX_SIMILARITY_ALIGN_LINES ||
      totalLineChars(oldLines) + totalLineChars(newLines) >
        MAX_SIMILARITY_ALIGN_CHARS;
    const pairs = (isLong ? alignNearbyLines : alignSimilarLines)(
      oldLines,
      newLines,
      isOver,
    );
    let oldCursor = 0;
    let newCursor = 0;
    for (const { oldIndex, newIndex } of pairs) {
      if (isOver()) {
        return;
      }
      if (oldIndex > oldCursor) {
        pushLineSlice("removed", oldLines.slice(oldCursor, oldIndex));
      }
      if (newIndex > newCursor) {
        pushLineSlice("added", newLines.slice(newCursor, newIndex));
      }
      pushWordDiffPair(oldLines[oldIndex] ?? "", newLines[newIndex] ?? "");
      oldCursor = oldIndex + 1;
      newCursor = newIndex + 1;
    }
    if (oldCursor < oldLines.length) {
      pushLineSlice("removed", oldLines.slice(oldCursor));
    }
    if (newCursor < newLines.length) {
      pushLineSlice("added", newLines.slice(newCursor));
    }
  };

  let index = 0;
  while (index < changes.length && !isOver()) {
    const change = changes.at(index);
    if (!change) {
      break;
    }
    const next = changes.at(index + 1);

    if (change.removed && next?.added) {
      pushChangedPairs(change.value, next.value);
      index += 2;
      continue;
    }
    if (change.added) {
      push({ kind: "added", text: change.value.join("\n") });
      index += 1;
      continue;
    }
    if (change.removed) {
      push({ kind: "removed", text: change.value.join("\n") });
      index += 1;
      continue;
    }

    // Unchanged run: keep only the lines adjacent to a change.
    const isFirst = index === 0;
    const isLast = index === changes.length - 1;
    const lines = change.value;
    const head = isFirst ? [] : lines.slice(0, CONTEXT_LINES);
    const tail = isLast ? [] : lines.slice(-CONTEXT_LINES);

    if (scope === "whole" || head.length + tail.length >= lines.length) {
      push({ kind: "unchanged", text: lines.join("\n") });
      index += 1;
      continue;
    }
    if (head.length > 0) {
      push({ kind: "unchanged", text: head.join("\n") });
    }
    push({ kind: "gap", text: "" });
    if (tail.length > 0) {
      push({ kind: "unchanged", text: tail.join("\n") });
    }
    index += 1;
  }

  return segments;
};

const SEGMENT_PREFIX: Record<"added" | "removed" | "unchanged", string> = {
  added: "+ ",
  removed: "- ",
  unchanged: "  ",
};

/** Reassemble one side of a merged "changed" pair from its runs. */
const joinRunsExcluding = (
  runs: readonly VersionDiffRun[],
  excluded: "ins" | "del",
): string => {
  let text = "";
  for (const run of runs) {
    if (run.kind !== excluded) {
      text += run.text;
    }
  }
  return text;
};

/**
 * Render segments as unified-diff-style text for an AI prompt
 * ("+ " added, "- " removed, "  " context, "@@" elided run).
 * Merged "changed" pairs are re-expanded into a -/+ line pair so the
 * prompt stays plain unified-diff text.
 */
export const diffSegmentsToText = (
  segments: readonly VersionDiffSegment[],
): string =>
  segments
    .map((segment) => {
      if (segment.kind === "gap") {
        return "@@";
      }
      if (segment.kind === "changed") {
        const oldText = joinRunsExcluding(segment.runs, "ins");
        const newText = joinRunsExcluding(segment.runs, "del");
        return `- ${oldText}\n+ ${newText}`;
      }
      const prefix = SEGMENT_PREFIX[segment.kind];
      return segment.text
        .split("\n")
        .map((line) => prefix + line)
        .join("\n");
    })
    .join("\n");
