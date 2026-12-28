import { diffArrays } from "diff";

/**
 * Lines that may differ before two texts count as wholly different: the search
 * for shared lines costs the square of what differs, on a server and in a
 * browser alike.
 */
const MAX_LINE_EDITS = 1000;

/** Consecutive lines that both versions have, or that one replaced. */
export type LineRun =
  | { type: "unchanged"; lines: string[] }
  | { type: "changed"; removed: string[]; added: string[] }
  /** Too different for its lines to be compared: all of the old, then the new. */
  | { type: "replaced"; removed: string[]; added: string[] };

const toLines = (text: string): string[] =>
  text === "" ? [] : text.replaceAll("\r\n", "\n").split("\n");

const compareMiddle = (removed: string[], added: string[]): LineRun[] => {
  if (removed.length === 0 && added.length === 0) {
    return [];
  }
  // Nothing to compare: lines were only added, or only removed.
  if (removed.length === 0 || added.length === 0) {
    return [{ type: "changed", removed, added }];
  }
  const parts = diffArrays(removed, added, { maxEditLength: MAX_LINE_EDITS });
  if (parts === undefined) {
    return [{ type: "replaced", removed, added }];
  }
  const runs: LineRun[] = [];
  for (const part of parts) {
    if (!part.added && !part.removed) {
      runs.push({ type: "unchanged", lines: part.value });
      continue;
    }
    const oldLines = part.removed ? part.value : [];
    const newLines = part.added ? part.value : [];
    // A replaced passage arrives as its removed and its added lines.
    const last = runs.at(-1);
    if (last?.type === "changed") {
      last.removed = last.removed.concat(oldLines);
      last.added = last.added.concat(newLines);
    } else {
      runs.push({ type: "changed", removed: oldLines, added: newLines });
    }
  }
  return runs;
};

const unchangedRun = (lines: string[]): LineRun[] =>
  lines.length === 0 ? [] : [{ type: "unchanged", lines }];

/**
 * Two versions of a text, line by line: a line is unchanged only when both
 * versions have it letter for letter. What they share at either end is set
 * aside first, so a passage too different to compare takes no more with it.
 */
export const compareLineRuns = (before: string, after: string): LineRun[] => {
  const oldLines = toLines(before);
  const newLines = toLines(after);
  const shorter = Math.min(oldLines.length, newLines.length);
  let start = 0;
  while (start < shorter && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let end = 0;
  while (
    end < shorter - start &&
    oldLines[oldLines.length - 1 - end] === newLines[newLines.length - 1 - end]
  ) {
    end += 1;
  }
  return [
    ...unchangedRun(newLines.slice(0, start)),
    ...compareMiddle(
      oldLines.slice(start, oldLines.length - end),
      newLines.slice(start, newLines.length - end),
    ),
    ...unchangedRun(newLines.slice(newLines.length - end)),
  ];
};

/** How many lines a change adds and removes. */
export const countChangedLines = (before: string, after: string) => {
  const count = { additions: 0, deletions: 0 };
  for (const run of compareLineRuns(before, after)) {
    if (run.type !== "unchanged") {
      count.additions += run.added.length;
      count.deletions += run.removed.length;
    }
  }
  return count;
};
