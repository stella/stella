/**
 * What makes a check a new one, and how the answer reads.
 */

import type { DecisionTypeKind } from "@stll/api-contract/case-law-decision-types";
import type { CitationRelationReading } from "@stll/api-contract/citation-check";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";

import type { CitationCheckTranslationKey } from "@/features/case-law/citation-check/citation-check-catalog";
import { citingSentenceOf } from "@/features/case-law/citation-check/citing-sentence.logic";
import { decisionReferencesIn } from "@/features/case-law/citation-check/decision-reference.logic";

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
type AutomaticCitationCheckSkip =
  "no_reference" | "no_sentence" | "already_checked";

export type AutomaticCitationCheckDecision =
  | { type: "run"; citation: string; claim: string; key: string }
  | { type: "skip"; reason: AutomaticCitationCheckSkip };

/**
 * Whether the paragraph the caret rests in has something to check.
 *
 * Asked once the writing there has settled, never per keystroke. `checked`
 * holds the keys this editor session has already asked about, so a caret
 * returning to a paragraph, or an edit to one of its other sentences, asks
 * nothing again: only a changed reference, or a change to the sentence it is
 * cited for, is a new question.
 */
export const decideAutomaticCitationCheck = ({
  checked,
  paragraphText,
}: {
  checked: ReadonlySet<string>;
  paragraphText: string;
}): AutomaticCitationCheckDecision => {
  const reference = decisionReferencesIn(paragraphText).at(0);
  if (reference === undefined) {
    return { type: "skip", reason: "no_reference" };
  }
  const claim = citingSentenceOf({ text: paragraphText }, reference);
  if (claim === null) {
    return { type: "skip", reason: "no_sentence" };
  }
  const citation = reference.text;
  const key = citationCheckKey({ citation, claim });
  if (checked.has(key)) {
    return { type: "skip", reason: "already_checked" };
  }
  return { type: "run", citation, claim, key };
};

/** What a finding calls the text it read. */
type CheckedDocument = "decision" | "opinion" | "document";

const CHECKED_DOCUMENT_OF_KIND = {
  judgment: "decision",
  order: "decision",
  finding: "decision",
  resolution: "decision",
  opinion: "opinion",
  decision: "decision",
  administrative_decision: "decision",
  ministry_of_justice_decision: "decision",
  penal_order: "decision",
  payment_order: "decision",
  uniformity_decision: "decision",
  principle_decision: "decision",
  merits_decision: "decision",
  leave_refused: "decision",
  court_direction: "document",
  statement_of_reasons: "document",
  minutes_extract: "document",
  signalling_decision: "decision",
  individual_tax_ruling: "document",
  general_tax_ruling: "document",
  tax_explanations: "document",
  binding_rate_information: "document",
  binding_excise_information: "document",
  protective_opinion: "opinion",
  top_up_tax_opinion: "opinion",
  other: "document",
} as const satisfies Record<DecisionTypeKind, CheckedDocument>;

/**
 * The noun a finding uses for the text it read. An Advocate General's opinion
 * is not the court speaking, and a kind nobody mapped is only a document.
 */
export const checkedDocumentOf = (
  kind: DecisionTypeKind | null,
): CheckedDocument =>
  kind === null ? "document" : CHECKED_DOCUMENT_OF_KIND[kind];

/**
 * How each answer reads: one tone, one label and one line saying what the
 * document's text does, total over the vocabulary the endpoint answers with, so a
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
