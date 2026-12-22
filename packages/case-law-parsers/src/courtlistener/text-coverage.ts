/**
 * What one text column of an opinion holds that another text does not.
 *
 * Columns of one opinion are conversions of the same decision, so they differ
 * in markup, punctuation and line breaks even where they say the same words.
 * Both are read as tokens, words and whole numbers, and aligned: each token of
 * one answers for one equal token of the other, so a repeated word, a digit or
 * a space inside a word that one of them drops is seen. A passage printed in
 * another place is held where the holder prints it in a row.
 *
 * As many words as can be are matched, so a word added in one place never hides
 * a match in another. Unlike passages share common words, and those matches say
 * nothing about the passages: a word or two between them is measured as part of
 * the passage, though still matched.
 *
 * A text holds more than another where the other's words are a subsequence of
 * its own, whatever the added words say: "did not find" holds more than "did
 * find". So more words never make a text the better one.
 */
import { normalizeUnicode } from "@stll/text-normalize";

import { type ColumnWork, spendWork } from "./column-work";
import {
  type Answers,
  answersOf,
  type ComparableText,
  textOfTokens,
} from "./moved-passages";
import { type Parting, partingsOf, type Tokens } from "./word-alignment";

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
  /** Letters and digits of every run, with the chance matches inside it. */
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
      readonly partings: readonly Parting[];
    }
  /** Too different, or too costly, to align: what is missing is not known. */
  | { readonly status: typeof TEXT_COMPARISON.UNALIGNED };

const UNALIGNED: TextComparison = { status: TEXT_COMPARISON.UNALIGNED };

const comparable = (text: string): string =>
  normalizeUnicode(text, "NFKC").toLowerCase();

const isNumber = (token: string): boolean => NUMBER.test(token);

/** `text` read for comparison, or null if the work ends first. */
export const comparableText = (
  text: string,
  work: ColumnWork,
): ComparableText | null => {
  if (work.status === "spent") {
    return null;
  }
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

/** Fewer matched tokens than this between unlike passages match by chance. */
const ISLAND_TOKENS = 3;

/** Partings measured as one passage, by its places in the text. */
type Stretch = {
  readonly textAt: number;
  readonly textEnd: number;
  readonly inHolder: boolean;
  readonly inText: boolean;
};

const joinedStretch = (before: Stretch, after: Stretch): Stretch | null => {
  const passages = [
    before.inHolder,
    before.inText,
    after.inHolder,
    after.inText,
  ].filter(Boolean).length;
  return passages >= 3 && after.textAt - before.textEnd < ISLAND_TOKENS
    ? {
        textAt: before.textAt,
        textEnd: after.textEnd,
        inHolder: true,
        inText: true,
      }
    : null;
};

/**
 * `partings`, joined over the chance matches between them. Such an island has
 * a passage of one list on both sides and one of the other list beside it.
 * Where the other list prints nothing of its own there, the words are its
 * running text with something inserted, as a line number is, and stay matched.
 */
const stretchesOf = (partings: readonly Parting[]): Stretch[] => {
  const stretches: Stretch[] = [];
  for (const { holder, text, textAt } of partings) {
    let last: Stretch = {
      textAt,
      textEnd: textAt + text.length,
      inHolder: holder.length > 0,
      inText: text.length > 0,
    };
    // A stretch that grew may reach the one before it.
    for (;;) {
      const before = stretches.at(-1);
      const joined = before === undefined ? null : joinedStretch(before, last);
      if (joined === null) {
        break;
      }
      stretches.pop();
      last = joined;
    }
    stretches.push(last);
  }
  return stretches;
};

const placesOf = (stretches: readonly Stretch[]): Set<number> => {
  const places = new Set<number>();
  for (const { textAt, textEnd } of stretches) {
    for (let place = textAt; place < textEnd; place += 1) {
      places.add(place);
    }
  }
  return places;
};

/** In code points: a letter outside the basic plane is one letter. */
export const sizeOf = (run: Tokens): number =>
  Array.from(run.join("").replaceAll(NUMBER_MARKS, "")).length;

/** A measured passage, and the tokens of it that nothing answers for. */
type MissingRun = {
  readonly passage: readonly string[];
  readonly unmatched: readonly string[];
};

type MissingRunsOptions = {
  readonly tokens: Tokens;
  readonly stretches: readonly Stretch[];
  readonly answers: Answers;
};

/**
 * The stretches less the passages that moved out of them, and whatever a moved
 * passage left unmatched between them. One with every token matched is held.
 */
const missingRunsOf = ({
  answers: { moved, unmatched },
  stretches,
  tokens,
}: MissingRunsOptions): MissingRun[] => {
  const runs: MissingRun[] = [];
  let open: { passage: string[]; unmatched: string[] } | null = null;
  let next = 0;
  for (const [place, token] of tokens.entries()) {
    while ((stretches[next]?.textEnd ?? Number.POSITIVE_INFINITY) <= place) {
      next += 1;
    }
    const isMeasured =
      !moved.has(place) &&
      (unmatched.has(place) ||
        (stretches[next]?.textAt ?? Number.POSITIVE_INFINITY) <= place);
    if (!isMeasured) {
      open = null;
      continue;
    }
    if (open === null) {
      open = { passage: [], unmatched: [] };
      runs.push(open);
    }
    open.passage.push(token);
    if (unmatched.has(place)) {
      open.unmatched.push(token);
    }
  }
  return runs.filter((run) => run.unmatched.length > 0);
};

const missingTextOf = (runs: readonly MissingRun[]): MissingText => {
  let characters = 0;
  let longestRun = 0;
  for (const { passage } of runs) {
    const size = sizeOf(passage);
    characters += size;
    longestRun = Math.max(longestRun, size);
  }
  return {
    kind: runs.every(({ unmatched }) => unmatched.every(isNumber))
      ? MISSING_TEXT_KIND.NUMBERS
      : MISSING_TEXT_KIND.WORDS,
    characters,
    longestRun,
  };
};

/** Letters and digits of a text. */
export const textSize = ({ tokens }: ComparableText): number => sizeOf(tokens);

type CompareColumnTextOptions = {
  readonly holder: ComparableText;
  readonly text: ComparableText;
  /**
   * Answers for whole passages only: a word it shares with `text` says
   * nothing about the word missing here. Each text is charged as it is read,
   * so however many there are, no more are read than the work allows.
   */
  readonly elsewhere: Iterable<ComparableText>;
  readonly work: ColumnWork;
};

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
  const count = ({ tokens }: ComparableText): boolean => {
    if (!spendWork(work, 1 + tokens.length)) {
      return false;
    }
    for (const token of tokens) {
      left.set(token, (left.get(token) ?? 0) + 1);
    }
    return true;
  };
  if (!count(holder)) {
    return null;
  }
  for (const sibling of elsewhere) {
    if (!count(sibling)) {
      return null;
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
  const { characters, kind } = missingTextOf([
    { passage: surplus, unmatched: surplus },
  ]);
  return surplus.length === 0
    ? { type: "order-only" }
    : { type: "surplus", kind, characters };
};

/**
 * Whether `holder`, with the passages of `elsewhere`, prints all of `text`.
 * It does where every word of `text` is matched in order, and `differs` names
 * the runs that are not. Work that ends leaves no partial answer.
 */
export const compareColumnText = ({
  elsewhere,
  frontWords = 0,
  holder,
  text,
  work,
}: CompareColumnTextOptions & {
  /** Words `holder` prints before those `text` most likely repeats. */
  readonly frontWords?: number | undefined;
}): TextComparison => {
  if (!spendWork(work, holder.tokens.length + text.tokens.length)) {
    return UNALIGNED;
  }
  if (isSameText(holder, text)) {
    return { status: TEXT_COMPARISON.HELD };
  }
  const partings = partingsOf({
    frontWords,
    holder: holder.tokens,
    text: text.tokens,
    work,
  });
  if (partings === null) {
    return UNALIGNED;
  }
  if (partings.every((parting) => parting.text.length === 0)) {
    return { status: TEXT_COMPARISON.HELD };
  }
  if (!spendWork(work, text.tokens.length + 2 * partings.length)) {
    return UNALIGNED;
  }
  const stretches = stretchesOf(partings);
  const unlike = placesOf(stretches);
  const answers = answersOf({
    elsewhere,
    holder,
    partings,
    text,
    unlike,
    work,
  });
  if (answers === null || !spendWork(work, text.tokens.length)) {
    return UNALIGNED;
  }
  const runs = missingRunsOf({ tokens: text.tokens, stretches, answers });
  return runs.length === 0
    ? { status: TEXT_COMPARISON.HELD }
    : {
        status: TEXT_COMPARISON.DIFFERS,
        missing: missingTextOf(runs),
        partings,
      };
};
