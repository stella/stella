/**
 * Finding a court-decision reference in text the writer selected or is
 * writing, what makes a check a new one, and how the answer reads.
 *
 * The editor offers "Check citation" only where there is something to check,
 * so the selection has to be scanned before the menu opens. Scanning does not
 * mean a second grammar: the candidates are windows of whitespace-separated
 * words, and `parseDecisionQuery` — the same reader the case-law search box
 * and the citator use — is what decides whether a window is an identifier.
 * A pattern shaped like the grammars would agree with them exactly until one
 * of them changed.
 */

import type { CitationRelationReading } from "@stll/api-contract/citation-check";
import {
  isWholeEntryIdentifier,
  parseDecisionQuery,
} from "@stll/api-contract/decision-query-intent";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";

import type { CitationCheckTranslationKey } from "@/features/case-law/citation-check/citation-check-catalog";
import { sentenceContaining } from "@/features/case-law/citation-check/citing-sentence.logic";

/**
 * Words a docket can span: `I. ÚS 1234/20` and `8 Afs 75/2005-130` are three,
 * and no declared grammar writes one in more.
 */
const IDENTIFIER_MAX_WORDS = 4;

/** Punctuation the surrounding sentence leaves on a reference. */
const OPENING_PUNCTUATION = "([{\"'«‚‘„";
const CLOSING_PUNCTUATION = ".,;:!?)]}\"'»„“”";

/**
 * The candidate without the punctuation around it, trimmed by index rather
 * than by an anchored pattern so a long run of marks costs one pass.
 */
const stripSurroundingPunctuation = (candidate: string): string => {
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
  return characters.slice(start, end).join("");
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

/**
 * The first court-decision reference the text names, as it is written.
 *
 * Leftmost first, longest at that position: `21 Cdo 1234/2020` beats the
 * `Cdo 1234/2020` inside it, which the grammar also accepts.
 */
export const findDecisionReference = (text: string): string | null => {
  const words = text.split(/\s+/u).filter((word) => word.length > 0);
  for (let start = 0; start < words.length; start += 1) {
    for (
      let span = Math.min(IDENTIFIER_MAX_WORDS, words.length - start);
      span > 0;
      span -= 1
    ) {
      const candidate = stripSurroundingPunctuation(
        words.slice(start, start + span).join(" "),
      );
      if (!REGISTER_MARK.test(candidate)) {
        continue;
      }
      // Whole candidates only: a reference the reader finds among other
      // words is found again at its own position.
      if (isWholeEntryIdentifier(parseDecisionQuery(candidate))) {
        return candidate;
      }
    }
  }
  return null;
};

/**
 * What makes two checks the same check: the reference and the sentence it
 * stands in, with runs of whitespace flattened so re-wrapping a line is not a
 * new claim. NUL joins them because no document text carries one.
 */
export const citationCheckKey = ({
  citation,
  claim,
}: {
  citation: string;
  claim: string;
}): string => `${citation}\u0000${claim.replace(/\s+/gu, " ").trim()}`;

/** Why an automatic check did not run, when it did not. */
type AutomaticCitationCheckSkip = "no_reference" | "already_checked";

export type AutomaticCitationCheckDecision =
  | { type: "run"; citation: string; claim: string; key: string }
  | { type: "skip"; reason: AutomaticCitationCheckSkip };

/**
 * Whether the paragraph the caret rests in has something to check.
 *
 * Asked once the writing there has settled, never per keystroke. `checked`
 * holds the keys this editor session has already asked about, so a caret
 * returning to a paragraph, or an edit to one of its other sentences, asks
 * nothing again: only a changed reference, or a change to the sentence around
 * it, is a new question.
 */
export const decideAutomaticCitationCheck = ({
  checked,
  paragraphText,
}: {
  checked: ReadonlySet<string>;
  paragraphText: string;
}): AutomaticCitationCheckDecision => {
  const citation = findDecisionReference(paragraphText);
  if (citation === null) {
    return { type: "skip", reason: "no_reference" };
  }
  const claim = sentenceContaining(paragraphText, citation);
  const key = citationCheckKey({ citation, claim });
  if (checked.has(key)) {
    return { type: "skip", reason: "already_checked" };
  }
  return { type: "run", citation, claim, key };
};

/**
 * How each answer reads: one tone, one label and one line saying what the
 * court's text does, total over the vocabulary the endpoint answers with, so a
 * relation added to the contract has no rendering until someone decides on
 * one.
 */
export const CITATION_RELATION_DISPLAY = {
  supports: {
    tone: "success",
    label: "citationCheck.supports",
    hint: "citationCheck.supportsHint",
  },
  contradicts: {
    tone: "destructive",
    label: "citationCheck.contradicts",
    hint: "citationCheck.contradictsHint",
  },
  does_not_address: {
    tone: "warning",
    label: "citationCheck.doesNotAddress",
    hint: "citationCheck.doesNotAddressHint",
  },
  // Amber, like "does not address": both are answers the writer has to go
  // and read the decision for, which is a different state from a green or a
  // red the writer can act on.
  uncertain: {
    tone: "warning",
    label: "citationCheck.uncertain",
    hint: "citationCheck.uncertainHint",
  },
} as const satisfies Record<
  CitationRelationReading,
  {
    tone: ReviewStatusTone;
    label: CitationCheckTranslationKey;
    hint: CitationCheckTranslationKey;
  }
>;
