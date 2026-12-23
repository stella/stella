import { panic } from "better-result";

import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";

import { escapeHtml } from "./citation-text";
import type { CitationRun } from "./citation-text";
import { quoteIn } from "./quotation";
import type { QuotationMarks } from "./quotation";

type SelectionCopySegment = { text: string; emphasis: boolean };

/** A citation as it closes a sentence and as it sits inside one. */
export type SelectionCitation = {
  inline: readonly SelectionCopySegment[];
  sentence: readonly SelectionCopySegment[];
};

/** A citation in one face throughout, or in runs that set titles in italics. */
export const punctuateCitation = (
  citation: string | readonly CitationRun[],
): SelectionCitation => {
  const inline =
    typeof citation === "string"
      ? [{ text: citation, emphasis: false }]
      : citation.map(({ style, text }) => ({
          text,
          emphasis: style === "italic",
        }));
  // A date or docket can already supply the citation's terminal period.
  const isClosed = inline.at(-1)?.text.endsWith(".") === true;
  return {
    inline,
    sentence: isClosed ? inline : [...inline, { text: ".", emphasis: false }],
  };
};

/** The citation as a sentence around it writes it, without its faces. */
export const inlineCitationText = ({ inline }: SelectionCitation): string =>
  inline.map(({ text }) => text).join("");

export type SelectionCopyText = {
  html: string;
  plain: string;
  segments: readonly SelectionCopySegment[];
};

type SelectionCopyTextOptions = {
  citation: SelectionCitation | null;
  /** The marks the quoted words take; the source's convention, not the UI's. */
  marks: QuotationMarks;
  mode: ReaderCopyMode;
  quote: string;
};

/**
 * Selected words as each copy choice of a selection bar writes them: the
 * structure every document shares, whatever cites it. The citation and the
 * quotation marks are the document's own.
 */
export const selectionCopyText = ({
  citation,
  marks,
  mode,
  quote,
}: SelectionCopyTextOptions): SelectionCopyText => {
  if (citation === null) {
    return copyTextFromSegments([{ text: quote, emphasis: true }], false);
  }
  const quoted = quoteIn(marks, quote);
  switch (mode) {
    case "quoteWithCitation": {
      return copyTextFromSegments(
        [
          { text: quoted, emphasis: true },
          { text: " ", emphasis: false },
          ...citation.sentence,
        ],
        false,
      );
    }
    case "citationWithQuote": {
      return copyTextFromSegments(
        [
          ...citation.inline,
          { text: " (", emphasis: false },
          { text: quoted, emphasis: true },
          { text: ").", emphasis: false },
        ],
        false,
      );
    }
    case "blockQuoteWithCitation": {
      return copyTextFromSegments(
        [
          { text: quote, emphasis: true },
          { text: "\n\n", emphasis: false },
          ...citation.sentence,
        ],
        true,
      );
    }
    case "textOnly": {
      return copyTextFromSegments([{ text: quote, emphasis: true }], false);
    }
    case "citationOnly": {
      return copyTextFromSegments(citation.sentence, false);
    }
    default: {
      mode satisfies never;
      return panic(`Unhandled mode: ${String(mode)}`);
    }
  }
};

const renderLineBreaks = (text: string): string =>
  escapeHtml(text).replaceAll("\n", "<br>");

const renderSegment = ({ emphasis, text }: SelectionCopySegment): string => {
  const rendered = renderLineBreaks(text);
  return emphasis ? `<em>${rendered}</em>` : rendered;
};

/** Neighbours in one face as one segment. */
const joinedSegments = (
  segments: readonly SelectionCopySegment[],
): SelectionCopySegment[] => {
  const joined: SelectionCopySegment[] = [];
  for (const { emphasis, text } of segments) {
    const previous = joined.at(-1);
    if (previous?.emphasis === emphasis) {
      joined[joined.length - 1] = { emphasis, text: previous.text + text };
    } else {
      joined.push({ emphasis, text });
    }
  }
  return joined;
};

const renderParagraphs = (
  segments: readonly SelectionCopySegment[],
): string[] => {
  const paragraphs = [""];
  for (const { emphasis, text } of segments) {
    const parts = text.split("\n\n");
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        paragraphs.push("");
      }
      paragraphs[paragraphs.length - 1] += renderSegment({
        emphasis,
        text: part,
      });
    }
  }
  return paragraphs;
};

const copyTextFromSegments = (
  parts: readonly SelectionCopySegment[],
  blockQuote: boolean,
): SelectionCopyText => {
  const segments = joinedSegments(parts);
  const plain = segments.map(({ text }) => text).join("");
  if (blockQuote) {
    const [quote, separator, ...rest] = segments;
    const citation = [
      ...(separator === undefined
        ? []
        : [{ ...separator, text: separator.text.trimStart() }]),
      ...rest,
    ];
    return {
      html: `<blockquote>${renderParagraphs(quote === undefined ? [] : [quote])
        .map((paragraph) => `<p>${paragraph}</p>`)
        .join("")}</blockquote><p>${citation.map(renderSegment).join("")}</p>`,
      plain,
      segments,
    };
  }
  const paragraphs = renderParagraphs(segments);
  if (paragraphs.length > 1) {
    return {
      html: paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join(""),
      plain,
      segments,
    };
  }
  return {
    html: paragraphs[0] ?? "",
    plain,
    segments,
  };
};
