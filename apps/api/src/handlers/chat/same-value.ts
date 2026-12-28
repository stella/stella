import { normalizeUnicode } from "@stll/text-normalize";
import { isUuid } from "@stll/uuid-codec";

import {
  exactValueAt,
  type ExactValues,
  exactValuesOf,
} from "@/api/lib/chat/exact-values";

/** A stretch of a text, from `start` up to `end`. */
export type TextRange = { start: number; end: number };

type SpellingDifference = {
  name: string;
  /** Two spellings that differ in this way alone. */
  example: readonly [string, string];
  /** Whether the spellings share a placeholder. A shared one is restored as
   *  the spelling it stands for, so a difference is `shared` only where an
   *  edit of a document still finds its text; any other spelling has a
   *  placeholder of its `own` and comes back as it was written. */
  placeholder: "own" | "shared";
  /** The text without the difference. */
  read: (text: string) => string;
};

const LINE_BREAK = String.raw`(?:\r\n|[\n\r\v\f\u0085\u2028\u2029])`;
const LINE_BREAKS = new RegExp(` ?${LINE_BREAK}(?: ?${LINE_BREAK})* ?`, "gu");
const ONE_LINE_BREAK = new RegExp(`^ ?${LINE_BREAK} ?$`, "u");
/** What a blank line is read as: it parts two texts. */
const BLANK_LINE = "\n\n";

const LETTER_CASE = {
  name: "letterCase",
  example: ["Ab", "AB"],
  placeholder: "own",
  read: (text) => text.toLowerCase().replaceAll("\u03C2", "\u03C3"),
} as const satisfies SpellingDifference;

/**
 * Every way in which two spellings of one value may differ, in the order they
 * are read away. Digits, their grouping, diacritics and dashes are no
 * spelling: a difference there is another value.
 */
export const SPELLING_DIFFERENCES = [
  {
    name: "noBreakSpace",
    example: ["a b", "a\u00A0b"],
    placeholder: "shared",
    read: (text) => text.replaceAll(/[\u00A0\u2007\u202F]/gu, " "),
  },
  {
    name: "softHyphen",
    example: ["ab", "a\u00ADb"],
    placeholder: "own",
    read: (text) => text.replaceAll("\u00AD", ""),
  },
  {
    name: "zeroWidth",
    example: ["ab", "a\u200Bb"],
    placeholder: "own",
    read: (text) => text.replaceAll(/\u200B|\u200C|\u200D|\u2060|\uFEFF/gu, ""),
  },
  {
    name: "tab",
    example: ["a b", "a\tb"],
    placeholder: "own",
    read: (text) => text.replaceAll("\t", " "),
  },
  {
    name: "otherSpace",
    example: ["a b", "a\u2009b"],
    placeholder: "own",
    read: (text) =>
      text.replaceAll(/[\u1680\u2000-\u2006\u2008-\u200A\u205F\u3000]/gu, " "),
  },
  {
    name: "severalSpaces",
    example: ["a b", "a  b"],
    placeholder: "own",
    read: (text) => text.replaceAll(/ {2,}/gu, " "),
  },
  {
    name: "lineBreak",
    example: ["a b", "a\nb"],
    placeholder: "own",
    read: (text) =>
      text.replaceAll(LINE_BREAKS, (breaks) =>
        ONE_LINE_BREAK.test(breaks) ? " " : BLANK_LINE,
      ),
  },
  {
    name: "decomposed",
    example: ["\u00E1", "a\u0301"],
    placeholder: "own",
    // The one capital whose small letter is longer stays in two parts, so
    // letter case moves no position.
    read: (text) =>
      normalizeUnicode(text, "NFC").replaceAll("\u0130", "I\u0307"),
  },
  {
    name: "noBreakHyphen",
    example: ["a-b", "a\u2011b"],
    placeholder: "own",
    read: (text) => text.replaceAll("\u2011", "-"),
  },
  {
    name: "apostrophe",
    example: ["a'b", "a\u2019b"],
    placeholder: "own",
    read: (text) => text.replaceAll("\u2019", "'"),
  },
  LETTER_CASE,
] as const satisfies readonly SpellingDifference[];

const SHARED_DIFFERENCES: readonly SpellingDifference[] =
  SPELLING_DIFFERENCES.filter(({ placeholder }) => placeholder === "shared");

const DIFFERENCES_BUT_CASE: readonly SpellingDifference[] =
  SPELLING_DIFFERENCES.filter(({ name }) => name !== LETTER_CASE.name);

const readWithout = (
  text: string,
  differences: readonly SpellingDifference[],
): string => {
  let read = text;
  for (const difference of differences) {
    read = difference.read(read);
  }
  return read;
};

/** What all spellings of one value have in common. */
export const valueKey = (value: string): string =>
  readWithout(value, SPELLING_DIFFERENCES);

/** `text` in small letters, each as long as it was in a text already read. */
export const inSmallLetters = (text: string): string => LETTER_CASE.read(text);

/** What all spellings that share one placeholder have in common. */
export const sharedSpellingOf = (value: string): string =>
  readWithout(value, SHARED_DIFFERENCES);

/** What takes no width. */
const NO_WIDTH = String.raw`\u00AD\u200B-\u200D\u2060\uFEFF`;
const NO_WIDTH_RUN = new RegExp(`[${NO_WIDTH}]+`, "gu");
/** The same with a mark after it. It parts no two words: a mark belongs to the
 *  letter before. */
const NO_WIDTH_AND_MARK = new RegExp(`[${NO_WIDTH}]+(\\p{M})?`, "gu");
/** The same, and every space other than the ordinary one. */
const GAP = String.raw`\t-\r\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000${NO_WIDTH}`;
const GAP_CHUNK = `[${NO_WIDTH}]+\\p{M}|[${GAP}][ ${GAP}]*| [ ${GAP}]+`;
/** The parts of a composed text that are read in another way. */
const COMPOSED_CHUNK = new RegExp(`${GAP_CHUNK}|[\\u0130\\u2011\\u2019]`, "gu");
/** The same for any other text, with the letters that may be composed. What
 *  stands between the syllables of a word is `inside` it. */
const HANGUL = String.raw`[\u1100-\u11FF\uAC00-\uD7A3]`;
const chunkWith = (inside: string): RegExp =>
  new RegExp(
    `${GAP_CHUNK}|${HANGUL}(?:${inside}${HANGUL})+|[^ ${GAP}\\p{M}](?:[${NO_WIDTH}]*\\p{M})+|[^ ${GAP}\\p{ASCII}]`,
    "gu",
  );
const CHUNK = chunkWith(`[${NO_WIDTH}]*`);
const PARTED_CHUNK = chunkWith("");

/** A text without its spelling differences, except for letter case. */
export type ReadText = {
  /** The parts that are read in another way than they are written. */
  changes: { read: TextRange; written: TextRange }[];
  text: string;
};

/** Characters without width stand `inside` a word, or are a gap that `parts`
 *  two. */
const readTextWith = (
  written: string,
  noWidth: "inside" | "parts",
): ReadText => {
  const changes: ReadText["changes"] = [];
  const readOfChunk = new Map<string, string>();
  const visible = written.replaceAll(NO_WIDTH_RUN, "");
  const decomposed = noWidth === "inside" ? CHUNK : PARTED_CHUNK;
  const pattern =
    normalizeUnicode(visible, "NFC") === visible ? COMPOSED_CHUNK : decomposed;
  let text = "";
  let from = 0;
  for (const { 0: chunk, index } of written.matchAll(pattern)) {
    const read =
      readOfChunk.get(chunk) ??
      readWithout(
        noWidth === "inside"
          ? chunk
          : chunk.replaceAll(
              NO_WIDTH_AND_MARK,
              (_, mark: string | undefined) => mark ?? " ",
            ),
        DIFFERENCES_BUT_CASE,
      );
    readOfChunk.set(chunk, read);
    if (read === chunk) {
      continue;
    }
    text += written.slice(from, index);
    const start = text.length;
    text += read;
    from = index + chunk.length;
    changes.push({
      read: { end: text.length, start },
      written: { end: from, start: index },
    });
  }
  text += written.slice(from);
  return { changes, text };
};

export const readTextOf = (written: string): ReadText =>
  readTextWith(written, "inside");

/** A text with each way to read it. */
export type TextReadings = { readings: readonly ReadText[]; written: string };

/** What takes no width may stand inside a word or part two, so a text with
 *  such a character is read in both ways. */
export const readingsOf = (written: string): TextReadings => {
  const inside = readTextOf(written);
  return {
    readings:
      written.search(NO_WIDTH_RUN) === -1
        ? [inside]
        : [inside, readTextWith(written, "parts")],
    written,
  };
};

/** The last of `changes`, in order, that begins where `isBefore` holds. */
const lastChangeOf = (
  changes: ReadText["changes"],
  isBefore: (start: number) => boolean,
) => {
  let low = 0;
  let high = changes.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const change = changes[middle];
    if (change !== undefined && isBefore(change.read.start)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return changes[low - 1];
};

/** Where `ranges` of the text as read stand in it as written. */
export const writtenRangesOf = (
  { changes }: ReadText,
  ranges: readonly TextRange[],
): TextRange[] =>
  ranges.map(({ end, start }) => {
    const opening = lastChangeOf(changes, (at) => at <= start);
    let writtenStart = start;
    if (opening !== undefined) {
      writtenStart =
        start < opening.read.end
          ? opening.written.start
          : opening.written.end + start - opening.read.end;
    }
    const closing = lastChangeOf(changes, (at) => at < end);
    const writtenEnd =
      closing === undefined
        ? end
        : closing.written.end + Math.max(0, end - closing.read.end);
    return { end: writtenEnd, start: writtenStart };
  });

const FIRST_LETTER = /\p{L}/u;

/** Whether the first letter of `text` is a small one. */
const startsSmall = (text: string): boolean => {
  const letter = FIRST_LETTER.exec(text)?.[0];
  return letter !== undefined && letter !== letter.toUpperCase();
};

/** What words are written with, as one text writes them. */
type WordCharacters = {
  /** Each word, and each character that is in none and follows none. */
  starts: RegExp;
  one: RegExp;
};

const wordCharactersOf = (characters: string): WordCharacters => ({
  one: new RegExp(`[${characters}]`, "uy"),
  starts: new RegExp(
    `(?<![${characters}])(?:[${characters}]+|[^${characters}])`,
    "gu",
  ),
});

const WRITTEN_WORDS = wordCharactersOf(String.raw`\p{L}\p{N}_`);
const READ_WORDS = wordCharactersOf(String.raw`\p{L}\p{N}_\p{M}`);

/** Values ready to be found in any spelling. */
export type ValueSpellings = {
  written: ExactValues;
  read: ExactValues;
  /** The values that are also found starting with a small letter: those
   *  written so, or without a letter, e-mail addresses and uuids. Any other is
   *  a word of the language there. */
  readSmall: ExactValues;
};

export const valueSpellingsOf = (
  values: readonly string[],
): ValueSpellings | undefined => {
  const keys = new Set<string>();
  const smallKeys = new Set<string>();
  for (const value of values) {
    const key = valueKey(value);
    if (key === "") {
      continue;
    }
    keys.add(key);
    if (
      startsSmall(value) ||
      value.includes("@") ||
      isUuid(key) ||
      !FIRST_LETTER.test(value)
    ) {
      smallKeys.add(key);
    }
  }
  if (keys.size === 0) {
    return undefined;
  }
  return {
    read: exactValuesOf(keys),
    readSmall: exactValuesOf(smallKeys),
    written: exactValuesOf(values),
  };
};

/** Every place where one of the values stands and is no part of a longer word,
 *  also inside or across another: two values may share a word. Of those that
 *  begin at one place it is the longest, which covers the others. */
const wholeWordsIn = (
  text: string,
  exact: ExactValues,
  { one, starts }: WordCharacters,
): TextRange[] => {
  if (exact.values.size === 0) {
    return [];
  }
  const fits = (_value: string, _start: number, end: number): boolean => {
    one.lastIndex = end;
    return !one.test(text);
  };
  const ranges: TextRange[] = [];
  for (const { index: start } of text.matchAll(starts)) {
    const value = exactValueAt(text, { exact, fits, start });
    if (value !== undefined) {
      ranges.push({ end: start + value.length, start });
    }
  }
  return ranges;
};

const readRangesIn = (
  text: ReadText,
  written: string,
  { read, readSmall }: ValueSpellings,
): TextRange[] => {
  const readText = inSmallLetters(text.text);
  const rangesOf = (exact: ExactValues) =>
    writtenRangesOf(text, wholeWordsIn(readText, exact, READ_WORDS));
  return [
    ...rangesOf(read).filter(
      ({ end, start }) => !startsSmall(written.slice(start, end)),
    ),
    ...rangesOf(readSmall),
  ];
};

/** Each of `ranges` with those of `others` it overlaps. Both lists are in
 *  order and free of overlaps of their own. */
export const withOverlaps = <T extends TextRange>(
  ranges: readonly T[],
  others: readonly TextRange[],
): { overlaps: TextRange[]; range: T }[] => {
  let first = 0;
  return ranges.map((range) => {
    while ((others[first]?.end ?? Infinity) <= range.start) {
      first += 1;
    }
    const overlaps: TextRange[] = [];
    for (let next = first; ; next += 1) {
      const other = others[next];
      if (other === undefined || other.start >= range.end) {
        break;
      }
      overlaps.push(other);
    }
    return { overlaps, range };
  });
};

/** The stretches that `ranges` cover together, in order: those that overlap
 *  are one. */
export const joinOverlaps = (ranges: readonly TextRange[]): TextRange[] => {
  const joined: TextRange[] = [];
  const ordered = ranges.toSorted((left, right) => left.start - right.start);
  for (const { end, start } of ordered) {
    const last = joined.at(-1);
    if (last !== undefined && start < last.end) {
      last.end = Math.max(last.end, end);
    } else {
      joined.push({ end, start });
    }
  }
  return joined;
};

/**
 * Where a text writes one of the values, in any spelling and in order: all
 * that is written exactly as a value, and all that any reading finds.
 */
export const spelledRangesIn = (
  { readings, written }: TextReadings,
  spellings: ValueSpellings,
): TextRange[] =>
  joinOverlaps([
    ...wholeWordsIn(written, spellings.written, WRITTEN_WORDS),
    ...readings.flatMap((text) => readRangesIn(text, written, spellings)),
  ]);
