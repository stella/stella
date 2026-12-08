import type { ReactNode } from "react";

import { BidiText } from "@stll/ui/bidi-text";

import { CitationChip } from "@/components/references/citation-chip";
import { leadInNamesCourt } from "@/components/references/citation-lead-in.logic";
import {
  citationNodeText,
  inlineDecisionCitationPresentation,
} from "@/components/references/decision-citation-chip.logic";
import type { DecisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";

type InlineDecisionCitationProps = {
  decision: DecisionCitationMetadata;
  /**
   * The answer's own words for the citation (a link's text, or the prose a
   * reader answer's marker follows). When they name the case, its number in
   * them becomes the link; otherwise they stay and the chip follows them.
   */
  citingText: ReactNode;
  /** The answer's prose before `citingText` (`rehypeCitationLeadIn`). */
  leadIn: string | undefined;
  paragraphNumber: number | null;
  onOpenInSidePanel: () => void;
};

/**
 * One decision citation inside an answer's prose, the way chat and the
 * reader's answers both draw it: one link per reference, never a badge that
 * repeats a court or a case number the words beside it already name.
 */
export const InlineDecisionCitation = ({
  decision,
  citingText,
  leadIn,
  paragraphNumber,
  onOpenInSidePanel,
}: InlineDecisionCitationProps) => {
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
  const precedingText = `${leadIn ?? ""}${citingWords}`;
  // When that text already names the court, the badge would say it twice
  // ("Shodně NS NS 30 Cdo …"): the case number alone is the citation,
  // quietly underlined like the rest of the prose.
  const chip = leadInNamesCourt(precedingText, decision) ? (
    <CitationChip
      kind="decision"
      decision={decision}
      label={
        <span className="whitespace-nowrap tabular-nums">
          <BidiText as="span">{decision.caseNumber}</BidiText>
        </span>
      }
      onOpenInSidePanel={onOpenInSidePanel}
      paragraphNumber={paragraphNumber}
    />
  ) : (
    <CitationChip
      kind="decision"
      decision={decision}
      onOpenInSidePanel={onOpenInSidePanel}
      presentation="inline"
      paragraphNumber={paragraphNumber}
    />
  );
  if (presentation.kind === "chip-replaces-text") {
    return (
      <>
        {presentation.before}
        {chip}
        {presentation.after}
      </>
    );
  }
  // Words that already end in a space (prose before a marker) need no other.
  const separator = citingWords === "" || /\s$/u.test(citingWords) ? "" : " ";
  return (
    <>
      {presentation.label}
      {separator}
      {chip}
    </>
  );
};
