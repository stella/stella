import { diffArrays } from "diff";

/**
 * Lines that may differ before two texts count as wholly different: the search
 * for shared lines costs the square of what differs, on a server and in a
 * browser alike.
 */
const MAX_LINE_EDITS = 1000;

/** Consecutive lines that both versions have, or that one replaced. */
export type LineRun =
  | { type: "unchanged"; before: string[]; after: string[] }
  | { type: "changed"; removed: string[]; added: string[] };

const toLines = (text: string): string[] =>
  text === "" ? [] : text.replaceAll("\r\n", "\n").split("\n");

/** A list item without its number, which moves with the items above it. */
const withoutItemNumber = (line: string): string =>
  line.replace(/^(\s*)\d+(?=[.)]\s)/u, "$1");

const compareRuns = (
  before: readonly string[],
  after: readonly string[],
  identity: (line: string) => string,
): LineRun[] => {
  const parts = diffArrays(before.map(identity), after.map(identity), {
    maxEditLength: MAX_LINE_EDITS,
  });
  if (parts === undefined) {
    return [{ type: "changed", removed: [...before], added: [...after] }];
  }
  const runs: LineRun[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const { added, removed, value } of parts) {
    const oldLines = added ? [] : before.slice(oldLine, oldLine + value.length);
    const newLines = removed
      ? []
      : after.slice(newLine, newLine + value.length);
    oldLine += oldLines.length;
    newLine += newLines.length;
    if (!added && !removed) {
      runs.push({ type: "unchanged", before: oldLines, after: newLines });
      continue;
    }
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

/**
 * Two versions of a text, line by line. A list item that only moved to another
 * number is unchanged, unless renumbering is all that happened.
 */
export const compareLineRuns = (before: string, after: string): LineRun[] => {
  const oldLines = toLines(before);
  const newLines = toLines(after);
  const runs = compareRuns(oldLines, newLines, withoutItemNumber);
  return before === after || runs.some(({ type }) => type === "changed")
    ? runs
    : compareRuns(oldLines, newLines, (line) => line);
};

/** How many lines a change adds and removes. */
export const countChangedLines = (before: string, after: string) => {
  const count = { additions: 0, deletions: 0 };
  for (const run of compareLineRuns(before, after)) {
    if (run.type === "changed") {
      count.additions += run.added.length;
      count.deletions += run.removed.length;
    }
  }
  return count;
};
