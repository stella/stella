import { panic } from "better-result";

import { compareLineRuns } from "@stll/skills/compare-text";
import type { ReviewDiffSegment } from "@stll/ui/review-diff-text";
import { diffWords } from "@stll/ui/review-word-diff";

/** One line of a comparison, with its place in either version. */
export type ComparedLine = {
  /** `replaced`: in a passage too different to be compared line by line. */
  change: "none" | "rewritten" | "replaced";
  id: number;
  newNumber: number | null;
  oldNumber: number | null;
  segments: ReviewDiffSegment[];
};

/** Lines around a change, or a run of unchanged ones far from any. */
export type ComparedRun = {
  type: "folded" | "shown";
  lines: ComparedLine[];
};

/** Lines sharing fewer of their words than this are two different lines. */
const REWRITTEN_LINE_SIMILARITY = 0.4;
/** How far ahead a removed line looks for the line that replaced it. */
const REWRITTEN_LINE_REACH = 20;
/** Unchanged lines kept around a change. */
const CONTEXT_LINES = 3;
/** Shorter unchanged runs stay on screen: hiding them would save nothing. */
const MIN_FOLDED_LINES = 4;

const wordsOf = (line: string): Set<string> =>
  new Set(line.toLowerCase().match(/[\p{L}\p{N}]+/gu));

/** The share of words two lines have in common, from 0 to 1. */
const similarity = (left: string, right: string): number => {
  const a = wordsOf(left);
  const b = wordsOf(right);
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  const shared = [...a].filter((word) => b.has(word)).length;
  return (2 * shared) / (a.size + b.size);
};

const rewrittenSegments = (before: string, after: string) => {
  const segments: ReviewDiffSegment[] = [];
  for (const { token, type } of diffWords(before, after)) {
    const last = segments.at(-1);
    if (last?.type === type) {
      last.text += token;
    } else {
      segments.push({ type, text: token });
    }
  }
  return segments;
};

type LinePair = { after: string | null; before: string | null };

/** Pair each removed line with the one that replaced it, in order. */
const pairLines = (
  removed: readonly string[],
  added: readonly string[],
): LinePair[] => {
  const pairs: LinePair[] = [];
  let next = 0;
  for (const before of removed) {
    const ahead = added
      .slice(next, next + REWRITTEN_LINE_REACH)
      .findIndex(
        (after) => similarity(before, after) >= REWRITTEN_LINE_SIMILARITY,
      );
    const after = ahead === -1 ? undefined : added[next + ahead];
    if (after === undefined) {
      pairs.push({ before, after: null });
      continue;
    }
    for (const line of added.slice(next, next + ahead)) {
      pairs.push({ before: null, after: line });
    }
    pairs.push({ before, after });
    next += ahead + 1;
  }
  return [
    ...pairs,
    ...added.slice(next).map((after) => ({ before: null, after })),
  ];
};

/** All the lines that went, then all that came. */
const unpairedLines = (
  removed: readonly string[],
  added: readonly string[],
): LinePair[] => [
  ...removed.map((before) => ({ before, after: null })),
  ...added.map((after) => ({ before: null, after })),
];

const changedSegments = ({ after, before }: LinePair): ReviewDiffSegment[] => {
  if (before !== null && after !== null) {
    return rewrittenSegments(before, after);
  }
  return before === null
    ? [{ type: "insert", text: after ?? panic("A change has a side") }]
    : [{ type: "delete", text: before }];
};

/**
 * Two versions of a text, line by line and then word by word inside a line
 * that was rewritten.
 */
export const compareLines = (before: string, after: string): ComparedLine[] => {
  const lines: ComparedLine[] = [];
  let oldLines = 0;
  let newLines = 0;
  for (const run of compareLineRuns(before, after)) {
    if (run.type !== "unchanged") {
      const pairs =
        run.type === "changed"
          ? pairLines(run.removed, run.added)
          : unpairedLines(run.removed, run.added);
      for (const pair of pairs) {
        oldLines += pair.before === null ? 0 : 1;
        newLines += pair.after === null ? 0 : 1;
        lines.push({
          change: run.type === "changed" ? "rewritten" : "replaced",
          id: lines.length,
          newNumber: pair.after === null ? null : newLines,
          oldNumber: pair.before === null ? null : oldLines,
          segments: changedSegments(pair),
        });
      }
      continue;
    }
    for (const text of run.lines) {
      oldLines += 1;
      newLines += 1;
      lines.push({
        change: "none",
        id: lines.length,
        newNumber: newLines,
        oldNumber: oldLines,
        segments: [{ type: "equal", text }],
      });
    }
  }
  return lines;
};

/** Fold the unchanged lines that are far from any change. */
export const foldUnchangedLines = (
  lines: readonly ComparedLine[],
): ComparedRun[] => {
  const near = new Set<number>();
  for (const { change, id } of lines) {
    if (change === "none") {
      continue;
    }
    for (let at = id - CONTEXT_LINES; at <= id + CONTEXT_LINES; at += 1) {
      near.add(at);
    }
  }
  const runs: ComparedRun[] = [];
  for (const line of lines) {
    const type = near.has(line.id) ? "shown" : "folded";
    const last = runs.at(-1);
    if (last?.type === type) {
      last.lines.push(line);
    } else {
      runs.push({ type, lines: [line] });
    }
  }
  return runs.map((run) =>
    run.lines.length < MIN_FOLDED_LINES ? { ...run, type: "shown" } : run,
  );
};

/** What a reviewer sees of a file: its changes, the rest folded. */
export const compareFile = (before: string, after: string): ComparedRun[] =>
  foldUnchangedLines(compareLines(before, after));
