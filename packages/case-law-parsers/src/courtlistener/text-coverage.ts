/**
 * What one text column of an opinion holds that another does not.
 *
 * Columns of one opinion are conversions of the same decision, so they differ
 * in markup, punctuation, spacing and line breaks even where they say the same
 * words. Both are read as their letters and digits alone, and a character
 * counts as held when a window of characters around it stands in the other
 * text, each occurrence there answering for one here. A passage printed twice
 * is therefore held only by a text that prints it twice; a passage moved to
 * another place is held.
 */
import { normalizeUnicode } from "@stll/text-normalize";

/**
 * Characters of one window. Shorter windows find chance matches in a long
 * text; longer ones let one changed letter hide more of its neighbours.
 */
const WINDOW = 12;

const WORD = /[\p{L}\p{N}]+/gu;
const NUMBERS_ONLY = /^\p{N}+$/u;

/** The letters and digits of `text`, in order, without case or spacing. */
export const comparableText = (text: string): string =>
  (normalizeUnicode(text, "NFKC").toLowerCase().match(WORD) ?? []).join("");

/**
 * The passages of one text that another does not hold. A letter that a
 * passage has in common with the text just outside it may count as held: a
 * size can be a few letters short, and a passage of only such letters (a
 * syllable doubled in place) is not seen.
 */
export type MissingText = {
  /** `numbers` where every passage is digits alone, as note and page numbers are. */
  readonly kind: "numbers" | "words";
  /** Letters and digits missing, over every passage. */
  readonly characters: number;
  /** Letters and digits of the longest passage. */
  readonly longestRun: number;
};

const sharedPrefix = (left: string, right: string): number => {
  const end = Math.min(left.length, right.length);
  let at = 0;
  while (at < end && left[at] === right[at]) {
    at += 1;
  }
  return at;
};

const sharedSuffix = (left: string, right: string, limit: number): number => {
  let length = 0;
  while (length < limit && left.at(-1 - length) === right.at(-1 - length)) {
    length += 1;
  }
  return length;
};

/** How often each window stands in `text`. */
const windowCounts = (text: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (let at = 0; at + WINDOW <= text.length; at += 1) {
    const window = text.slice(at, at + WINDOW);
    counts.set(window, (counts.get(window) ?? 0) + 1);
  }
  return counts;
};

/** The passages of `text` that no window of `holder` covers. */
const uncoveredRuns = (text: string, holder: string): string[] => {
  if (text.length < WINDOW) {
    return text === "" || holder.includes(text) ? [] : [text];
  }
  const available = windowCounts(holder);
  const runs: string[] = [];
  let coveredTo = 0;
  for (let at = 0; at + WINDOW <= text.length; at += 1) {
    const window = text.slice(at, at + WINDOW);
    const left = available.get(window) ?? 0;
    if (left === 0) {
      continue;
    }
    available.set(window, left - 1);
    if (at > coveredTo) {
      runs.push(text.slice(coveredTo, at));
    }
    coveredTo = at + WINDOW;
  }
  if (coveredTo < text.length) {
    runs.push(text.slice(coveredTo));
  }
  return runs;
};

/**
 * What `text` holds that `holder` lacks, or null where `holder` holds all of
 * it. Both are {@link comparableText}.
 */
export const missingFrom = (
  holder: string,
  text: string,
): MissingText | null => {
  if (holder === text) {
    return null;
  }
  // The ends the texts share need no search. A window's width of each stays,
  // so a change beside them is still read with its neighbours.
  const prefix = sharedPrefix(text, holder);
  const suffix = sharedSuffix(
    text,
    holder,
    Math.min(text.length, holder.length) - prefix,
  );
  const start = Math.max(0, prefix - WINDOW);
  const end = Math.max(0, suffix - WINDOW);
  const runs = uncoveredRuns(
    text.slice(start, text.length - end),
    holder.slice(start, holder.length - end),
  );
  if (runs.length === 0) {
    return null;
  }
  let characters = 0;
  let longestRun = 0;
  for (const run of runs) {
    characters += run.length;
    longestRun = Math.max(longestRun, run.length);
  }
  return {
    kind: runs.every((run) => NUMBERS_ONLY.test(run)) ? "numbers" : "words",
    characters,
    longestRun,
  };
};
