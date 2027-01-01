import { panic } from "better-result";

import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
import { NATIONAL_CITATION_STYLE } from "@stll/citations/citation-style";
import type {
  ActiveCitationStyle,
  CitationStyleName,
} from "@stll/citations/citation-style";
import { jurisdictionQuotationMarks } from "@stll/citations/national-decision";
import {
  citationStyleChoice,
  citePrimarySource,
} from "@stll/citations/primary-citation";
import type { PrimarySource } from "@stll/citations/primary-citation";
import {
  punctuateCitation,
  selectionCopyText,
} from "@stll/citations/quoted-copy";
import type { SelectionCopyText } from "@stll/citations/quoted-copy";
import { flattenInlineText, type Inline } from "@stll/legal-ast/inline";
import { GAP_ELLIPSIS } from "@stll/legal-ast/text-gap";

import { readerSpansParagraphs } from "@/components/legal-reader/annotations/reader-annotation-target";
import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import { rangeOfSpan } from "@/components/legal-reader/annotations/selection-anchor";
import type { SelectionAnchor } from "@/components/legal-reader/annotations/selection-anchor";
import { parseDecisionDate } from "@/lib/decision-date";

/** Chrome that must never leak into a quotation. */
const QUOTE_CHROME_SELECTOR = "[data-reader-chrome], .reader-note-ref";
const TEXT_GAP_SELECTOR = "[data-reader-gap]";

const BLOCK_BOUNDARY_SELECTOR =
  "p, h1, h2, h3, h4, h5, h6, li, blockquote, th, td";

// Retain the selected script runs through formatting wrappers. Offsets for
// saved annotations are measured separately on the untouched DOM.
const selectedInlines = (root: Element): Inline[] => {
  const inlines: Inline[] = [];
  const visit = (parent: Element): void => {
    for (const node of parent.childNodes) {
      if (node instanceof Text) {
        inlines.push({ type: "text", text: node.data });
      } else if (node instanceof Element) {
        switch (node.tagName) {
          case "SUP":
            inlines.push({
              type: "superscript",
              children: selectedInlines(node),
              ...(node instanceof HTMLElement &&
              node.dataset["scriptRole"] === "note-mark"
                ? { role: "note-mark" as const }
                : {}),
            });
            break;
          case "A":
            inlines.push({
              type: "link",
              href: node.getAttribute("href") ?? "",
              children: selectedInlines(node),
            });
            break;
          case "SUB":
            inlines.push({
              type: "subscript",
              children: selectedInlines(node),
            });
            break;
          case "BR":
            inlines.push({ type: "line-break" });
            break;
          default:
            visit(node);
        }
      }
    }
  };
  visit(root);
  return inlines;
};

export const cleanSelectionText = (
  range: Range,
  target: ReaderAnnotationTarget["type"] = "decision",
): string => {
  const holder =
    range.startContainer.ownerDocument?.createElement("div") ?? null;
  if (holder === null) {
    return "";
  }
  holder.append(range.cloneContents());
  // A gap first: a selection may hold only the notice drawn in it, which is chrome.
  const ancestor = range.commonAncestorContainer;
  const element =
    ancestor instanceof Element ? ancestor : ancestor.parentElement;
  const insideGap =
    element !== null && element.closest(TEXT_GAP_SELECTOR) !== null;
  if (insideGap) {
    if (holder.textContent.length > 0) {
      holder.textContent = GAP_ELLIPSIS;
    }
  } else {
    for (const gap of holder.querySelectorAll(TEXT_GAP_SELECTOR)) {
      if (gap.textContent.length > 0) {
        gap.textContent = GAP_ELLIPSIS;
      }
    }
  }
  for (const el of holder.querySelectorAll(QUOTE_CHROME_SELECTOR)) {
    el.remove();
  }
  // textContent concatenates block elements without any separator, gluing
  // the last word of one paragraph to the first of the next; give each
  // block an explicit boundary before flattening.
  for (const block of holder.querySelectorAll(BLOCK_BOUNDARY_SELECTOR)) {
    block.append("\n");
  }
  return flattenInlineText(
    selectedInlines(holder),
    target === "statute" ? "law" : "search",
  )
    .replaceAll(/[^\S\n]+/gu, " ")
    .replaceAll(/ *\n */gu, "\n")
    .trim();
};

type SpansTextOptions = {
  root: HTMLElement | null;
  spans: readonly SelectionAnchor[];
  target: ReaderAnnotationTarget["type"];
};

/**
 * The words of a passage for whoever is handed it. A span's own quote is its
 * anchor on the rendered letters, where a raised 25 after 10 is "1025"; it
 * stands in only where the page no longer has the span's paragraph.
 */
export const spansText = ({ root, spans, target }: SpansTextOptions): string =>
  spans
    .map((span) => {
      const range = root === null ? null : rangeOfSpan(root, span);
      const text = range === null ? "" : cleanSelectionText(range, target);
      return text === "" ? span.quote : text;
    })
    .join(" ");

type ReaderPassage = {
  locator: string | null;
  /** The paragraphs the passage covers, first one first. */
  spans: readonly { blockAnchorId: string }[];
  target: ReaderAnnotationTarget;
};

const primarySourceOf = ({
  locator,
  spans,
  target,
}: ReaderPassage): PrimarySource => {
  switch (target.type) {
    case "decision":
      return {
        type: "decision",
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
      };
    case "statute":
      return {
        type: "statute",
        country: target.country,
        documentType: target.documentType,
        eli: target.eli,
        provision: locator,
        title: target.officialTitle,
        versionValidFrom: target.versionValidFrom,
      };
    default:
      target satisfies never;
      return panic(`Unhandled reader target: ${String(target)}`);
  }
};

/** The passage's citation in the national form, whatever style is in use. */
export const readerTargetCitation = (passage: ReaderPassage) => {
  const citation = citePrimarySource(
    primarySourceOf(passage),
    NATIONAL_CITATION_STYLE,
  );
  return citation === null ? null : punctuateCitation(citation);
};

/** The styles offered beside the passage's copy; null where none matters. */
export const readerStyleChoice = (
  passage: ReaderPassage,
  active: ActiveCitationStyle<CitationStyleName>,
) => citationStyleChoice(primarySourceOf(passage), active);

type CopyTextOptions = {
  mode: ReaderCopyMode;
  selected: Omit<ReaderPassage, "target"> & { cleanText: string };
  style: CitationStyleName;
  target: ReaderAnnotationTarget;
};

export const copyTextFor = ({
  mode,
  selected: { cleanText, ...place },
  style,
  target,
}: CopyTextOptions): SelectionCopyText => {
  const citation = citePrimarySource(
    primarySourceOf({ ...place, target }),
    style,
  );
  return selectionCopyText({
    citation: citation === null ? null : punctuateCitation(citation),
    marks: jurisdictionQuotationMarks(target.country),
    mode,
    quote: cleanText,
  });
};
