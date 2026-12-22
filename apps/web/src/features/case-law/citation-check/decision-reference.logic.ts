/**
 * Finding court-decision references in prose.
 *
 * Scanning does not mean a second grammar: the candidates are windows of
 * whitespace-separated words, and `parseDecisionQuery` (the same reader the
 * case-law search box and the citator use) is what decides whether a window
 * is an identifier. A pattern shaped like the grammars would agree with them
 * exactly until one of them changed.
 */

import {
  isWholeEntryIdentifier,
  parseDecisionQuery,
} from "@stll/api-contract/decision-query-intent";

/**
 * Words a docket can span: `I. ÚS 1234/20` and `8 Afs 75/2005-130` are three,
 * and no declared grammar writes one in more.
 */
const IDENTIFIER_MAX_WORDS = 4;

/** Punctuation the surrounding sentence leaves on a reference. */
const OPENING_PUNCTUATION = "([{\"'«‚‘„";
const CLOSING_PUNCTUATION = ".,;:!?)]}\"'»„“”";

type StrippedCandidate = {
  text: string;
  /** Length of the punctuation taken off each side. */
  before: number;
  after: number;
};

/**
 * The candidate without the punctuation around it, trimmed by index rather
 * than by an anchored pattern so a long run of marks costs one pass.
 */
const stripSurroundingPunctuation = (candidate: string): StrippedCandidate => {
  const characters = Array.from(candidate);
  let start = 0;
  let end = characters.length;
  while (
    start < end &&
    OPENING_PUNCTUATION.includes(characters[start] ?? " ")
  ) {
    start += 1;
  }
  while (
    end > start &&
    CLOSING_PUNCTUATION.includes(characters[end - 1] ?? " ")
  ) {
    end -= 1;
  }
  return {
    text: characters.slice(start, end).join(""),
    before: characters.slice(0, start).join("").length,
    after: characters.slice(end).join("").length,
  };
};

/**
 * A reference carries a court's register mark, which is never one letter.
 *
 * Without this the scan offers the action on `č. 89/2012`, a statute number,
 * which every Czech brief is full of: it is a well-formed docket to the
 * grammar and resolves to nothing. The action is an offer, so the cost of
 * declining a real one-letter register is a menu entry that does not appear,
 * while the cost of accepting statute numbers is the entry appearing on half
 * the paragraphs in a pleading.
 */
const REGISTER_MARK = /\p{L}{2}/u;

/** Every identifier carries a number, so a window without one is not parsed. */
const DIGIT = /\d/u;

export type DecisionReference = {
  /** The reference as written, its words one space apart. */
  text: string;
  start: number;
  end: number;
};

/**
 * The court-decision references the text names, in order.
 *
 * Leftmost first, longest at that position: `21 Cdo 1234/2020` beats the
 * `Cdo 1234/2020` inside it, which the grammar also accepts.
 */
export const decisionReferencesIn = (text: string): DecisionReference[] => {
  const words = Array.from(text.matchAll(/\S+/gu), (match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
  const referenceAt = (first: number) => {
    for (
      let span = Math.min(IDENTIFIER_MAX_WORDS, words.length - first);
      span > 0;
      span -= 1
    ) {
      const window = words.slice(first, first + span);
      const written = window.map((word) => word.text).join(" ");
      if (!DIGIT.test(written)) {
        return null;
      }
      const candidate = stripSurroundingPunctuation(written);
      // Whole candidates only: a reference the reader finds among other
      // words is found again at its own position.
      if (
        REGISTER_MARK.test(candidate.text) &&
        isWholeEntryIdentifier(parseDecisionQuery(candidate.text))
      ) {
        return {
          span,
          reference: {
            text: candidate.text,
            start: (window.at(0)?.start ?? 0) + candidate.before,
            end: (window.at(-1)?.end ?? 0) - candidate.after,
          },
        };
      }
    }
    return null;
  };

  const references: DecisionReference[] = [];
  let first = 0;
  while (first < words.length) {
    const found = referenceAt(first);
    if (found === null) {
      first += 1;
      continue;
    }
    references.push(found.reference);
    first += found.span;
  }
  return references;
};
