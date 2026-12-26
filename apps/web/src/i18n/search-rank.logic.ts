import { minOf } from "@stll/collections";
import { foldSearchMatchText } from "@stll/text-normalize";

/** How well a text answers a query, best first. */
const MATCH = {
  whole: 0,
  start: 1,
  wordStart: 2,
  inside: 3,
  wordForms: 4,
} as const;

const NO_MATCH = Number.POSITIVE_INFINITY;

const LETTER_OR_DIGIT = /[\p{L}\p{N}]$/u;

const fold = (text: string): string => foldSearchMatchText(text.toWellFormed());

const textRank = (text: string, query: string): number => {
  const folded = fold(text);
  if (folded === query) {
    return MATCH.whole;
  }
  let at = folded.indexOf(query);
  if (at === -1) {
    return NO_MATCH;
  }
  if (at === 0) {
    return MATCH.start;
  }
  while (at !== -1) {
    if (!LETTER_OR_DIGIT.test(folded.slice(0, at))) {
      return MATCH.wordStart;
    }
    at = folded.indexOf(query, at + 1);
  }
  return MATCH.inside;
};

const WORD_BREAK = /[^\p{L}\p{N}]+/u;

const wordsOf = (folded: string): string[] =>
  folded.split(WORD_BREAK).filter((word) => word !== "");

/** The words of a text, a hyphenated one read apart and as one ("e-mail"). */
const readings = (folded: string): string[][] => [
  wordsOf(folded),
  wordsOf(folded.replaceAll("-", "")),
];

/** Two forms of a word share at least this much of their beginning, */
const STEM_MIN_LENGTH = 4;
/** and differ in no more than an ending. */
const ENDING_MAX_LENGTH = 2;

const isFormOf = (word: string, other: string): boolean => {
  let shared = 0;
  while (shared < word.length && word[shared] === other[shared]) {
    shared += 1;
  }
  return (
    shared >= STEM_MIN_LENGTH &&
    Math.max(word.length, other.length) - shared <= ENDING_MAX_LENGTH
  );
};

/** Fewer letters than this stand inside too many words to mean one. */
const INSIDE_MIN_LENGTH = 3;

/** Whether every word typed begins a word of the text or is another form of
 *  one ("faktura" and "faktury"). */
const matchesWordForms = (text: string, query: string): boolean => {
  const words = readings(fold(text)).flat();
  return readings(query).some(
    (typed) =>
      typed.length > 0 &&
      typed.every((part) =>
        words.some((word) => word.startsWith(part) || isFormOf(part, word)),
      ),
  );
};

type RankBySearchQueryOptions<T> = {
  items: readonly T[];
  query: string;
  /** The texts an item is found by, the most telling first. */
  fields: (item: T) => readonly string[];
  /** `word-forms` also finds a text by other forms of its words, last, and
   *  leaves out a few letters that only stand inside a word. */
  matching?: "text" | "word-forms";
};

/**
 * The items that match what the person typed, the best match first: the whole
 * text, then its start, the start of a word in it, and anywhere inside. Case,
 * accents and letter variants are ignored as everywhere in the app
 * (`@stll/text-normalize`). Of equal matches those by the first text lead, then
 * the given order counts; a blank query keeps every item.
 */
export const rankBySearchQuery = <T>({
  fields,
  items,
  matching = "text",
  query,
}: RankBySearchQueryOptions<T>): T[] => {
  const folded = fold(query.trim());
  if (folded === "") {
    return [...items];
  }
  const rankOf = (text: string): number => {
    const rank = textRank(text, folded);
    if (matching === "text") {
      return rank;
    }
    if (rank === MATCH.inside && folded.length < INSIDE_MIN_LENGTH) {
      return NO_MATCH;
    }
    return rank === NO_MATCH && matchesWordForms(text, folded)
      ? MATCH.wordForms
      : rank;
  };
  return items
    .map((item) => {
      const ranks = fields(item).map(rankOf);
      const rank = minOf(ranks);
      return { item, rank, byName: ranks.at(0) === rank ? 0 : 1 };
    })
    .filter(({ rank }) => rank !== NO_MATCH)
    .toSorted((a, b) => a.rank - b.rank || a.byName - b.byName)
    .map(({ item }) => item);
};
