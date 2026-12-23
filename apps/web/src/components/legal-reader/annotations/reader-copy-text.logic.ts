import { panic } from "better-result";

import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
import {
  formatNationalDecision,
  jurisdictionQuotationMarks,
} from "@stll/citations/national-decision";
import { formatNationalStatute } from "@stll/citations/national-statute";
import {
  punctuateCitation,
  selectionCopyText,
} from "@stll/citations/quoted-copy";
import type { SelectionCopyText } from "@stll/citations/quoted-copy";

import { readerSpansParagraphs } from "@/components/legal-reader/annotations/reader-annotation-target";
import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import { parseDecisionDate } from "@/lib/decision-date";

/** Chrome that must never leak into a quotation. */
const QUOTE_CHROME_SELECTOR = "[data-reader-chrome], .reader-note-ref";

const BLOCK_BOUNDARY_SELECTOR = "p, h1, h2, h3, h4, h5, h6, li, blockquote";

export const cleanSelectionText = (range: Range): string => {
  const holder =
    range.startContainer.ownerDocument?.createElement("div") ?? null;
  if (holder === null) {
    return "";
  }
  holder.append(range.cloneContents());
  for (const el of holder.querySelectorAll(QUOTE_CHROME_SELECTOR)) {
    el.remove();
  }
  // textContent concatenates block elements without any separator, gluing
  // the last word of one paragraph to the first of the next; give each
  // block an explicit boundary before flattening.
  for (const block of holder.querySelectorAll(BLOCK_BOUNDARY_SELECTOR)) {
    block.append("\n");
  }
  return holder.textContent
    .replaceAll(/[^\S\n]+/gu, " ")
    .replaceAll(/ *\n */gu, "\n")
    .trim();
};

/** The citation a copied quotation carries. */
export const readerTargetCitation = ({
  locator,
  spans,
  target,
}: {
  locator: string | null;
  /** The paragraphs the passage covers, first one first. */
  spans: readonly { blockAnchorId: string }[];
  target: ReaderAnnotationTarget;
}) => {
  switch (target.type) {
    case "decision": {
      const citation = formatNationalDecision({
        caseNumber: target.caseNumber,
        caseNumberType: target.caseNumberType,
        country: target.country,
        court: target.court,
        decisionDate: parseDecisionDate(target.decisionDate),
        decisionType: target.decisionType,
        ecli: target.ecli,
        name: target.name,
        paragraph: readerSpansParagraphs({ spans, target }),
        pincite: locator,
      });
      return citation === null ? null : punctuateCitation(citation);
    }
    case "statute": {
      return punctuateCitation(
        formatNationalStatute({
          eli: target.eli,
          provision: locator,
          title: target.title,
          versionValidFrom: target.versionValidFrom,
        }),
      );
    }
    default: {
      target satisfies never;
      return panic(`Unhandled reader target: ${String(target)}`);
    }
  }
};

type CopyTextOptions = {
  mode: ReaderCopyMode;
  selected: {
    cleanText: string;
    locator: string | null;
    spans: readonly { blockAnchorId: string }[];
  };
  target: ReaderAnnotationTarget;
};

export const copyTextFor = ({
  mode,
  selected,
  target,
}: CopyTextOptions): SelectionCopyText =>
  selectionCopyText({
    citation: readerTargetCitation({
      locator: selected.locator,
      spans: selected.spans,
      target,
    }),
    marks: jurisdictionQuotationMarks(target.country),
    mode,
    quote: selected.cleanText,
  });
