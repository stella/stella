import { diffArrays } from "diff";

import { pushEach } from "@stll/collections";
import type { ReviewDiffSegment } from "@stll/ui/review-diff-text";
import { diffWords } from "@stll/ui/review-word-diff";

type Line = {
  changed: boolean;
  segments: ReviewDiffSegment[];
};

/** A line and its place in the comparison. */
export type ComparedLine = Line & { id: number };

/** Lines sharing fewer of their words than this are two different lines. */
const REWRITTEN_LINE_SIMILARITY = 0.4;
/** How far ahead a removed line looks for the line that replaced it. */
const REWRITTEN_LINE_REACH = 20;
/** Unchanged lines kept around a change. */
const CONTEXT_LINES = 3;
/** Shorter unchanged runs stay on screen: hiding them would save nothing. */
const MIN_FOLDED_LINES = 4;

const toLines = (text: string): string[] =>
  text === "" ? [] : text.replaceAll("\r\n", "\n").split("\n");

/** A list item without its number, which moves with the items above it. */
const withoutItemNumber = (line: string): string =>
  line.replace(/^(\s*)\d+(?=[.)]\s)/u, "$1");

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

const wholeLine = (type: ReviewDiffSegment["type"], text: string): Line => ({
  changed: type !== "equal",
  segments: [{ type, text }],
});

const rewrittenLine = (before: string, after: string): Line => {
  const segments: ReviewDiffSegment[] = [];
  for (const { token, type } of diffWords(before, after)) {
    const last = segments.at(-1);
    if (last?.type === type) {
      last.text += token;
    } else {
      segments.push({ type, text: token });
    }
  }
  return { changed: true, segments };
};

/** Pair each removed line with the one that replaced it, in order. */
const compareChangedLines = (
  removed: readonly string[],
  added: readonly string[],
): Line[] => {
  const lines: Line[] = [];
  let next = 0;
  for (const before of removed) {
    const ahead = added
      .slice(next, next + REWRITTEN_LINE_REACH)
      .findIndex(
        (after) => similarity(before, after) >= REWRITTEN_LINE_SIMILARITY,
      );
    const after = ahead === -1 ? undefined : added[next + ahead];
    if (after === undefined) {
      lines.push(wholeLine("delete", before));
      continue;
    }
    for (const line of added.slice(next, next + ahead)) {
      lines.push(wholeLine("insert", line));
    }
    lines.push(rewrittenLine(before, after));
    next += ahead + 1;
  }
  return [
    ...lines,
    ...added.slice(next).map((line) => wholeLine("insert", line)),
  ];
};

const compareBy = (
  before: string,
  after: string,
  key: (line: string) => string,
): Line[] => {
  const lines: Line[] = [];
  const newLines = toLines(after);
  let position = 0;
  let removed: string[] = [];
  let added: string[] = [];
  const closeChange = () => {
    pushEach(lines, compareChangedLines(removed, added));
    removed = [];
    added = [];
  };
  const parts = diffArrays(toLines(before), newLines, {
    comparator: (left, right) => key(left) === key(right),
  });
  for (const part of parts) {
    if (part.removed) {
      pushEach(removed, part.value);
      continue;
    }
    // The line as it will read, with the number it will have.
    const current = newLines.slice(position, position + part.value.length);
    position += part.value.length;
    if (part.added) {
      pushEach(added, current);
      continue;
    }
    closeChange();
    pushEach(
      lines,
      current.map((line) => wholeLine("equal", line)),
    );
  }
  closeChange();
  return lines;
};

/**
 * Two versions of a text, line by line and then word by word inside a line
 * that was rewritten. A list item that only moved to another number is
 * unchanged, unless renumbering is all that happened.
 */
export const compareLines = (before: string, after: string): ComparedLine[] => {
  const lines = compareBy(before, after, withoutItemNumber);
  const shown =
    before === after || lines.some(({ changed }) => changed)
      ? lines
      : compareBy(before, after, (line) => line);
  return shown.map((line, id) => ({ ...line, id }));
};

export type ComparedRun = {
  type: "folded" | "shown";
  lines: ComparedLine[];
};

/** Fold the unchanged lines that are far from any change. */
export const foldUnchangedLines = (
  lines: readonly ComparedLine[],
): ComparedRun[] => {
  const near = new Set<number>();
  for (const { changed, id } of lines) {
    if (!changed) {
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
