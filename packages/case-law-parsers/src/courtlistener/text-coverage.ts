/**
 * What one text column of an opinion holds that another text does not.
 *
 * Columns of one opinion are conversions of the same decision, so they differ
 * in markup, punctuation, spacing and line breaks even where they say the same
 * words. Both are read as tokens, words and whole numbers, and aligned: each
 * token of one answers for one token of the other, so a repeated word or a
 * digit that one of them drops is seen. A passage printed in another place is
 * held where the holder has that passage left over.
 */
import { diffArrays } from "diff";

import { normalizeUnicode } from "@stll/text-normalize";

/**
 * A number with the marks inside it ("1,050", "10.50", ".50"), or a word's
 * letters. Marks around a number and between words are typography.
 */
const TOKEN =
  /(?<![\p{L}\p{N}.])\.\p{N}+(?:[.,]\p{N}+)*|\p{N}+(?:[.,]\p{N}+)*|\p{L}[\p{L}\p{M}]*/gu;
const NUMBER = /^\.?\p{N}/u;
const NUMBER_MARKS = /[.,]/gu;

/**
 * Tokens of one passage: enough that two texts sharing it print the same
 * passage, not the same phrase.
 */
const PASSAGE_TOKENS = 8;

/**
 * Tokens that may differ between two aligned passages before the alignment is
 * given up. A count, not a time, so one record always reads the same.
 */
const MAX_EDIT_TOKENS = 1000;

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
  /** Too different to align, so what is missing is not known. */
  | { readonly status: typeof TEXT_COMPARISON.UNALIGNED };

type Tokens = readonly string[];
type PassagePositions = ReadonlyMap<string, readonly number[]>;

/** A text read once and compared many times. */
export type ComparableText = {
  readonly tokens: Tokens;
  /** Equal for two texts that differ in spacing and typography alone. */
  readonly spelling: () => string;
  readonly passages: () => PassagePositions;
};

const isNumber = (token: string): boolean => NUMBER.test(token);

/**
 * Words run together, so "plain tiff" is "plaintiff"; numbers stay apart, so
 * "10 50" is not "1050".
 */
const spellingOf = (tokens: Tokens): string =>
  tokens.map((token) => (isNumber(token) ? `|${token}|` : token)).join("");

const passageAt = (tokens: Tokens, at: number): string =>
  tokens.slice(at, at + PASSAGE_TOKENS).join(" ");

const passagePositions = (tokens: Tokens): PassagePositions => {
  const positions = new Map<string, number[]>();
  for (let at = 0; at + PASSAGE_TOKENS <= tokens.length; at += 1) {
    const passage = passageAt(tokens, at);
    const known = positions.get(passage);
    if (known === undefined) {
      positions.set(passage, [at]);
    } else {
      known.push(at);
    }
  }
  return positions;
};

const textOfTokens = (tokens: Tokens): ComparableText => {
  let positions: PassagePositions | undefined;
  let spelling: string | undefined;
  return {
    tokens,
    spelling: () => (spelling ??= spellingOf(tokens)),
    passages: () => (positions ??= passagePositions(tokens)),
  };
};

export const comparableText = (text: string): ComparableText =>
  textOfTokens(
    Array.from(
      normalizeUnicode(text, "NFKC").toLowerCase().matchAll(TOKEN),
      ([token]) => token,
    ),
  );

/** `first` and `second` as one text, in the order a decision prints them. */
export const joinTexts = (
  first: ComparableText,
  second: ComparableText,
): ComparableText => textOfTokens([...first.tokens, ...second.tokens]);

/** Equal tokens at `holder` and `text`, `length` of them. */
type Match = {
  readonly holder: number;
  readonly text: number;
  readonly length: number;
};

/** The longest chain of `matches`, sorted by `text`, that also rises in `holder`. */
const risingChain = (matches: readonly Match[]): Match[] => {
  const before = new Map<Match, Match | undefined>();
  /** The last match of the best chain of each length. */
  const ends: Match[] = [];
  for (const match of matches) {
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const end = ends[middle];
      if (end !== undefined && end.holder < match.holder) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    before.set(match, low === 0 ? undefined : ends[low - 1]);
    ends[low] = match;
  }
  const chain: Match[] = [];
  for (
    let match = ends.at(-1);
    match !== undefined;
    match = before.get(match)
  ) {
    chain.push(match);
  }
  return chain.toReversed();
};

/**
 * Passages each text prints once, in the order both print them. They split
 * two long texts into short stretches that are aligned on their own.
 */
const anchorsOf = (holder: ComparableText, text: ComparableText): Match[] => {
  const shared: Match[] = [];
  for (const [passage, at] of text.passages()) {
    const held = holder.passages().get(passage);
    const [textAt] = at;
    const [holderAt] = held ?? [];
    if (
      at.length === 1 &&
      held?.length === 1 &&
      textAt !== undefined &&
      holderAt !== undefined
    ) {
      shared.push({ holder: holderAt, text: textAt, length: PASSAGE_TOKENS });
    }
  }
  const anchors: Match[] = [];
  for (const match of risingChain(shared)) {
    const last = anchors.at(-1);
    if (
      last === undefined ||
      (match.text >= last.text + last.length &&
        match.holder >= last.holder + last.length)
    ) {
      anchors.push(match);
    } else if (match.holder - last.holder === match.text - last.text) {
      // The next window of the same passage: one longer match.
      anchors[anchors.length - 1] = {
        holder: last.holder,
        text: last.text,
        length: match.text + match.length - last.text,
      };
    }
  }
  return anchors;
};

/** One place where the texts part: what each prints there and the other does not. */
type Parting = { readonly holder: Tokens; readonly text: Tokens };

/** The partings of two stretches, or null past {@link MAX_EDIT_TOKENS}. */
const partingsBetween = (holder: Tokens, text: Tokens): Parting[] | null => {
  if (holder.length === 0 && text.length === 0) {
    return [];
  }
  if (holder.length === 0 || text.length === 0) {
    return [{ holder, text }];
  }
  const changes = diffArrays([...holder], [...text], {
    maxEditLength: MAX_EDIT_TOKENS,
  });
  if (changes === undefined) {
    return null;
  }
  const partings: { holder: string[]; text: string[] }[] = [];
  let open: { holder: string[]; text: string[] } | null = null;
  for (const { added, removed, value } of changes) {
    if (!added && !removed) {
      open = null;
      continue;
    }
    if (open === null) {
      open = { holder: [], text: [] };
      partings.push(open);
    }
    (added ? open.text : open.holder).push(...value);
  }
  return partings;
};

const partingsOf = (
  holder: ComparableText,
  text: ComparableText,
): Parting[] | null => {
  const partings: Parting[] = [];
  let holderAt = 0;
  let textAt = 0;
  const end: Match = {
    holder: holder.tokens.length,
    text: text.tokens.length,
    length: 0,
  };
  for (const anchor of [...anchorsOf(holder, text), end]) {
    const between = partingsBetween(
      holder.tokens.slice(holderAt, anchor.holder),
      text.tokens.slice(textAt, anchor.text),
    );
    if (between === null) {
      return null;
    }
    partings.push(...between);
    holderAt = anchor.holder + anchor.length;
    textAt = anchor.text + anchor.length;
  }
  return partings;
};

/** Whether `holder` prints all of `text` there, with other spaces in its words. */
const isRespaced = ({ holder, text }: Parting): boolean => {
  const wanted = spellingOf(text);
  return holder.some((_, from) => {
    let spelled = "";
    for (const token of holder.slice(from)) {
      spelled += spellingOf([token]);
      if (spelled.length >= wanted.length) {
        break;
      }
    }
    return spelled === wanted;
  });
};

/** Equal to no token, so no passage runs from one parting into the next. */
const PARTING_END = "";

/** A text some passages of which are already matched, each token once. */
type Remainder = {
  readonly source: ComparableText;
  readonly used: Set<number>;
};

/** How many tokens of `run` from `from` on stand unmatched at `at`. */
const matchLength = (
  run: Tokens,
  from: number,
  { source, used }: Remainder,
  at: number,
): number => {
  let length = 0;
  while (
    from + length < run.length &&
    run[from + length] === source.tokens[at + length] &&
    !used.has(at + length)
  ) {
    length += 1;
  }
  return length;
};

/**
 * The parts of `run` that no remainder prints as a passage. Each token of a
 * remainder answers once, so a passage printed twice needs two.
 */
const withoutMovedPassages = (
  run: Tokens,
  remainders: readonly Remainder[],
): Tokens[] => {
  const left: Tokens[] = [];
  let open = 0;
  let at = 0;
  while (at + PASSAGE_TOKENS <= run.length) {
    const passage = passageAt(run, at);
    let best: { remainder: Remainder; from: number; length: number } | null =
      null;
    for (const remainder of remainders) {
      for (const from of remainder.source.passages().get(passage) ?? []) {
        const length = matchLength(run, at, remainder, from);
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

const sizeOf = (run: Tokens): number =>
  run.join("").replaceAll(NUMBER_MARKS, "").length;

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

/**
 * Whether `holder`, with the passages of `elsewhere`, prints all of `text`.
 * `elsewhere` answers for whole passages only: a word it shares with `text`
 * says nothing about the word missing here.
 */
export const compareColumnText = (
  holder: ComparableText,
  text: ComparableText,
  elsewhere: readonly ComparableText[] = [],
): TextComparison => {
  if (holder.spelling() === text.spelling()) {
    return { status: TEXT_COMPARISON.HELD };
  }
  const partings = partingsOf(holder, text);
  if (partings === null) {
    return { status: TEXT_COMPARISON.UNALIGNED };
  }
  const apart = partings.filter(
    (parting) => parting.text.length === 0 || !isRespaced(parting),
  );
  const missing = apart.filter((parting) => parting.text.length > 0);
  if (missing.length === 0) {
    return { status: TEXT_COMPARISON.HELD };
  }
  const leftOver = textOfTokens(
    apart.flatMap((parting) => [...parting.holder, PARTING_END]),
  );
  const remainders = [leftOver, ...elsewhere].map((source): Remainder => ({
    source,
    used: new Set(),
  }));
  const runs = missing.flatMap((parting) =>
    withoutMovedPassages(parting.text, remainders),
  );
  return runs.length === 0
    ? { status: TEXT_COMPARISON.HELD }
    : { status: TEXT_COMPARISON.DIFFERS, missing: missingTextOf(runs) };
};
