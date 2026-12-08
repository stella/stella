import type { ReactNode } from "react";

import { leadInNamesCourt } from "@/components/references/citation-lead-in.logic";
import {
  citationNodeText,
  inlineDecisionCitationPresentation,
} from "@/components/references/decision-citation-chip.logic";
import type { DecisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";

/**
 * How one decision citation sits in a line of prose, for the link and for
 * its plain text alike: whether the case number in the words becomes the
 * link, whether the words before it already name the court (so the court's
 * code is not said twice), and what separates the words from a chip that
 * follows them.
 */
export const inlineDecisionCitationLayout = (
  citingText: ReactNode,
  leadIn: string | undefined,
  decision: DecisionCitationMetadata,
) => {
  const presentation = inlineDecisionCitationPresentation(
    citingText,
    decision.caseNumber,
  );
  const citingWords =
    presentation.kind === "chip-replaces-text"
      ? presentation.before
      : citationNodeText(presentation.label);
  // Everything a reader sees just before the chip: the answer's prose and,
  // when the citing text runs ahead of the case number, that text too.
  const courtNamed = leadInNamesCourt(
    `${leadIn ?? ""}${citingWords}`,
    decision,
  );
  // Words that already end in a space (prose before a marker) need no other.
  const separator = citingWords === "" || /\s$/u.test(citingWords) ? "" : " ";
  return { presentation, courtNamed, separator };
};

/**
 * The words an inline decision citation reads as in plain text: the citing
 * words with the citation drawn where the link draws it, the court's code
 * unless the words before it name the court, then the case number and the
 * paragraph mark (`paragraphMark`, already formatted) when one is cited.
 */
export const inlineDecisionCitationText = ({
  citingText,
  leadIn,
  decision,
  paragraphMark,
}: {
  citingText: string;
  leadIn: string;
  decision: DecisionCitationMetadata;
  paragraphMark: string | null;
}): string => {
  const { presentation, courtNamed, separator } = inlineDecisionCitationLayout(
    citingText,
    leadIn,
    decision,
  );
  const citation = [
    courtNamed ? null : decision.courtShortCode,
    decision.caseNumber,
    paragraphMark,
  ]
    .filter((part) => part !== null && part !== "")
    .join(" ");
  return presentation.kind === "chip-replaces-text"
    ? `${presentation.before}${citation}${presentation.after}`
    : `${citingText}${separator}${citation}`;
};
