/**
 * What one text column of an opinion holds that another text does not.
 *
 * Columns of one opinion are conversions of the same decision, so they differ
 * in markup, punctuation and line breaks even where they say the same words.
 * Both are read as tokens, words and whole numbers, and aligned: each token of
 * one answers for one equal token of the other, so a repeated word, a digit or
 * a space inside a word that one of them drops is seen. A passage printed in
 * another place is held where the holder has that passage left over.
 *
 * A text holds more than another where the other's words are a subsequence of
 * its own, whatever the added words say: "did not find" holds more than "did
 * find". So more words never make a text the better one.
 */
import { normalizeUnicode } from "@stll/text-normalize";

import { type ColumnWork, spendWork } from "./column-work";
import {
  partingsOf,
  PASSAGE_TOKENS,
  passageAt,
  type PassagePositions,
  passagePositions,
  type Tokens,
} from "./word-alignment";

/**
 * A number with the marks inside it ("1,050", "10.50", ".50"), or a word's
 * letters. Marks around a number and between words are typography.
 */
const TOKEN =
  /(?<![\p{L}\p{N}.])\.\p{N}+(?:[.,]\p{N}+)*|\p{N}+(?:[.,]\p{N}+)*|\p{L}[\p{L}\p{M}]*/gu;
const NUMBER = /^\.?\p{N}/u;
const NUMBER_MARKS = /[.,]/gu;

export const MISSING_TEXT_KIND = {
  /** Every missing token is a number, as note, line and page numbers are. */
  NUMBERS: "numbers",
  WORDS: "words",
} as const;

/** What a text holds and its holder lacks. */
export type MissingText = {
  readonly kind: (typeof MISSING_TEXT_KIND)[keyof typeof MISSING_TEXT_KIND];
  /** Letters and digits missing, over every run. */
  readonly characters: number;
  /** Letters and digits of the longest run. */
  readonly longestRun: number;
};

/** What counting words alone proves of a text that could not be aligned. */
export type SurplusText =
  /** Every word is printed often enough; only their order may differ. */
  | { readonly type: "order-only" }
  | ({ readonly type: "surplus" } & Pick<MissingText, "kind" | "characters">);

export const TEXT_COMPARISON = {
  HELD: "held",
  DIFFERS: "differs",
  UNALIGNED: "unaligned",
} as const;

export type TextComparison =
  | { readonly status: typeof TEXT_COMPARISON.HELD }
  | {
      readonly status: typeof TEXT_COMPARISON.DIFFERS;
      readonly missing: MissingText;
    }
  /** Too different, or too costly, to align: what is missing is not known. */
  | { readonly status: typeof TEXT_COMPARISON.UNALIGNED };

const UNALIGNED: TextComparison = { status: TEXT_COMPARISON.UNALIGNED };

/** A text read once and compared many times. */
export type ComparableText = {
  readonly tokens: Tokens;
  /** Where each passage stands, built and charged once; null if work ends. */
  readonly passages: (work: ColumnWork) => PassagePositions | null;
};

const comparable = (text: string): string =>
  normalizeUnicode(text, "NFKC").toLowerCase();

const isNumber = (token: string): boolean => NUMBER.test(token);

const textOfTokens = (tokens: Tokens): ComparableText => {
  let positions: PassagePositions | undefined;
  return {
    tokens,
    passages: (work) => {
      if (positions === undefined) {
        if (!spendWork(work, tokens.length * PASSAGE_TOKENS)) {
          return null;
        }
        positions = passagePositions(tokens);
      }
      return positions;
    },
  };
};

/** `text` read for comparison, or null if the work ends first. */
export const comparableText = (
  text: string,
  work: ColumnWork,
): ComparableText | null => {
  const tokens: string[] = [];
  for (const [token] of comparable(text).matchAll(TOKEN)) {
    if (!spendWork(work, 1)) {
      return null;
    }
    tokens.push(token);
  }
  return textOfTokens(tokens);
};

type JoinTextsOptions = {
  readonly first: ComparableText;
  readonly second: ComparableText;
  readonly work: ColumnWork;
};

/** `first` and `second` as one text, in the order a decision prints them. */
export const joinTexts = ({
  first,
  second,
  work,
}: JoinTextsOptions): ComparableText | null =>
  spendWork(work, first.tokens.length + second.tokens.length)
    ? textOfTokens([...first.tokens, ...second.tokens])
    : null;

/** Whether two texts differ in typography alone. */
export const isSameText = (
  left: ComparableText,
  right: ComparableText,
): boolean =>
  left.tokens.length === right.tokens.length &&
  left.tokens.every((token, at) => token === right.tokens[at]);

/** Equal to no token, so no passage runs from one parting into the next. */
const PARTING_END = "";

/** A text some passages of which are already matched, each token once. */
type Remainder = {
  readonly source: ComparableText;
  readonly used: Set<number>;
};

type MatchLengthOptions = {
  readonly run: Tokens;
  readonly from: number;
  readonly remainder: Remainder;
  readonly at: number;
  readonly work: ColumnWork;
};

/**
 * How many tokens of `run` from `from` on stand unmatched at `at`, or null if
 * the work ends first.
 */
const matchLength = ({
  at,
  from,
  remainder: { source, used },
  run,
  work,
}: MatchLengthOptions): number | null => {
  for (let length = 0; ; length += 1) {
    if (!spendWork(work, 1)) {
      return null;
    }
    if (
      from + length >= run.length ||
      run[from + length] !== source.tokens[at + length] ||
      used.has(at + length)
    ) {
      return length;
    }
  }
};

/**
 * The parts of `run` that no remainder prints as a passage, or null once the
 * work is spent. Each token of a remainder answers once, so a passage printed
 * twice needs two.
 */
const withoutMovedPassages = (
  run: Tokens,
  remainders: readonly Remainder[],
  work: ColumnWork,
): Tokens[] | null => {
  const left: Tokens[] = [];
  let open = 0;
  let at = 0;
  while (at + PASSAGE_TOKENS <= run.length) {
    if (!spendWork(work, PASSAGE_TOKENS + remainders.length)) {
      return null;
    }
    const passage = passageAt(run, at);
    let best: { remainder: Remainder; from: number; length: number } | null =
      null;
    for (const remainder of remainders) {
      const positions = remainder.source.passages(work);
      if (positions === null) {
        return null;
      }
      for (const from of positions.get(passage) ?? []) {
        const length = matchLength({
          run,
          from: at,
          remainder,
          at: from,
          work,
        });
        if (length === null) {
          return null;
        }
        if (length >= PASSAGE_TOKENS && length > (best?.length ?? 0)) {
          best = { remainder, from, length };
        }
      }
    }
    if (best === null) {
      at += 1;
      continue;
    }
    for (let each = 0; each < best.length; each += 1) {
      best.remainder.used.add(best.from + each);
    }
    if (at > open) {
      left.push(run.slice(open, at));
    }
    at += best.length;
    open = at;
  }
  if (open < run.length) {
    left.push(run.slice(open));
  }
  return left;
};

/** In code points: a letter outside the basic plane is one letter. */
const sizeOf = (run: Tokens): number =>
  Array.from(run.join("").replaceAll(NUMBER_MARKS, "")).length;

const missingTextOf = (runs: readonly Tokens[]): MissingText => {
  let characters = 0;
  let longestRun = 0;
  for (const run of runs) {
    const size = sizeOf(run);
    characters += size;
    longestRun = Math.max(longestRun, size);
  }
  return {
    kind: runs.every((run) => run.every(isNumber))
      ? MISSING_TEXT_KIND.NUMBERS
      : MISSING_TEXT_KIND.WORDS,
    characters,
    longestRun,
  };
};

/** Letters and digits of a text. */
export const textSize = ({ tokens }: ComparableText): number => sizeOf(tokens);

/**
 * The tokens `text` prints more often than `holder` and `elsewhere` together,
 * or null once the work is spent. Each holds one of them at most, in any
 * order, so an alignment would never find less missing.
 */
export const surplusText = ({
  elsewhere,
  holder,
  text,
  work,
}: CompareColumnTextOptions): SurplusText | null => {
  const left = new Map<string, number>();
  for (const { tokens } of [holder, ...elsewhere]) {
    if (!spendWork(work, tokens.length)) {
      return null;
    }
    for (const token of tokens) {
      left.set(token, (left.get(token) ?? 0) + 1);
    }
  }
  if (!spendWork(work, text.tokens.length)) {
    return null;
  }
  const surplus = text.tokens.filter((token) => {
    const held = left.get(token) ?? 0;
    left.set(token, held - 1);
    return held <= 0;
  });
  const { characters, kind } = missingTextOf([surplus]);
  return surplus.length === 0
    ? { type: "order-only" }
    : { type: "surplus", kind, characters };
};

type CompareColumnTextOptions = {
  readonly holder: ComparableText;
  readonly text: ComparableText;
  /**
   * Answers for whole passages only: a word it shares with `text` says
   * nothing about the word missing here.
   */
  readonly elsewhere: readonly ComparableText[];
  readonly work: ColumnWork;
};

/**
 * Whether `holder`, with the passages of `elsewhere`, prints all of `text`.
 * It does where every word of `text` is matched in order, and `differs` names
 * the runs that are not. Words scattered through a passage only the holder
 * prints are no match. Work that ends leaves no partial answer.
 */
export const compareColumnText = ({
  elsewhere,
  holder,
  text,
  work,
}: CompareColumnTextOptions): TextComparison => {
  if (!spendWork(work, holder.tokens.length + text.tokens.length)) {
    return UNALIGNED;
  }
  if (isSameText(holder, text)) {
    return { status: TEXT_COMPARISON.HELD };
  }
  const passages = holder.passages(work);
  const partings =
    passages === null
      ? null
      : partingsOf({
          holder: holder.tokens,
          passages,
          text: text.tokens,
          work,
        });
  if (partings === null) {
    return UNALIGNED;
  }
  const missing = partings.filter((parting) => parting.text.length > 0);
  if (missing.length === 0) {
    return { status: TEXT_COMPARISON.HELD };
  }
  // The left-over stretches are no longer than the holder, with one end each.
  if (!spendWork(work, holder.tokens.length + partings.length)) {
    return UNALIGNED;
  }
  const leftOver = textOfTokens(
    partings.flatMap((parting) => [...parting.holder, PARTING_END]),
  );
  const remainders = [leftOver, ...elsewhere].map((source): Remainder => ({
    source,
    used: new Set(),
  }));
  const runs: Tokens[] = [];
  for (const parting of missing) {
    const left = withoutMovedPassages(parting.text, remainders, work);
    if (left === null) {
      return UNALIGNED;
    }
    runs.push(...left);
  }
  return runs.length === 0
    ? { status: TEXT_COMPARISON.HELD }
    : { status: TEXT_COMPARISON.DIFFERS, missing: missingTextOf(runs) };
};
