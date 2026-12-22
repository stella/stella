import type { ReactNode } from "react";

import { BidiText } from "@stll/ui/bidi-text";

import { CitationChip } from "@/components/references/citation-chip";
import { CitationClosing } from "@/components/references/citation-closing";
import type { DecisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";
import {
  absorbedCourtPrefix,
  inlineDecisionCitationLayout,
} from "@/components/references/inline-decision-citation.logic";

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
  /** Trailing bare court abbreviation absorbed by `rehypeCitationLeadIn`. */
  absorbedCourt?: string | undefined;
  paragraphNumber: number | null;
  onOpenInSidePanel: () => void;
  /** What the answer can check about the citation (`DecisionCitationChip`). */
  check?: ReactNode;
  /** Punctuation after the citation, kept on the chip's line (`CitationClosing`). */
  closing?: ReactNode;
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
  absorbedCourt,
  paragraphNumber,
  onOpenInSidePanel,
  check,
  closing,
}: InlineDecisionCitationProps) => {
  const { presentation, courtNamed, separator } = inlineDecisionCitationLayout(
    citingText,
    leadIn,
    decision,
  );
  const restoredPrefix = absorbedCourtPrefix(
    absorbedCourt,
    decision.courtShortCode,
    courtNamed,
  );
  // When the words before it already name the court in full words, the badge
  // would say it twice ("Nejvyšší soud [NS] 30 Cdo …"): the case number alone
  // is the citation, quietly underlined like the rest of the prose.
  const chip = courtNamed ? (
    <CitationChip
      kind="decision"
      check={check}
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
      check={check}
      decision={decision}
      onOpenInSidePanel={onOpenInSidePanel}
      presentation="inline"
      paragraphNumber={paragraphNumber}
    />
  );
  if (presentation.kind === "chip-replaces-text") {
    return (
      <>
        {restoredPrefix}
        {presentation.before}
        <CitationClosing closing={closing}>
          {chip}
          {presentation.after}
        </CitationClosing>
      </>
    );
  }
  return (
    <>
      {restoredPrefix}
      {presentation.label}
      {separator}
      <CitationClosing closing={closing}>{chip}</CitationClosing>
    </>
  );
};
