// parser-output-unchanged: [sk-nss-index] The recorded index documents retain their projected text and styling across font changes.
// parser-output-unchanged: report the existing table boundary to retention without changing which lines build blocks.
// parser-output-unchanged: segments and inlines are appended through pushEach instead of spread into push; same elements, same order.
/**
 * Slovak Courts PDF parser.
 *
 * Extracts structured DocumentAst from court decision PDFs
 * using Darkline's text extraction with line/font info.
 *
 * Darkline provides:
 *   - Per-line text with bounding boxes
 *   - Font name per span (Arial-BoldMT vs ArialMT)
 *   - Font size per span (20pt title vs 10pt body)
 *
 * Per-line extraction gives us real line breaks and bold
 * detection without heuristics.
 *
 * SK court PDFs have a consistent structure:
 *
 *   Súd: ...                          (header, skipped)
 *   Spisová značka: ...               (header, skipped)
 *   ECLI: ...                         (header, skipped)
 *
 *   Uznesenie                         (title, large font)
 *
 *   Court name ... takto              (intro)
 *   r o z h o d o l :                 (bold, section heading)
 *   I. ...                            (holding)
 *   II. ...                           (holding)
 *
 *   o d ô v o d n e n i e :           (bold, section heading)
 *   1. ...                            (reasoning)
 *   2. ...                            (reasoning)
 *
 *   P o u č e n i e :                 (bold, section heading)
 *   ...
 *
 *   V {City} dňa ...                  (closing)
 *   Mgr. ...                          (signature)
 */

import { courtParagraphNumbers } from "@stll/case-law-parsers/court-paragraph-numbers";
import {
  buildBoldRanges,
  isBoldFont,
  normalizeSpanText,
  readPdfTextPages,
  segmentsToInlines,
  UnreadableCourtPdfError,
} from "@stll/case-law-parsers/court-pdf-text";
import type {
  PdfSegment,
  PdfSpan,
} from "@stll/case-law-parsers/court-pdf-text";
import { pushEach } from "@stll/collections";
import { createBlockAnchorAllocator } from "@stll/legal-ast/block-anchors";
import type {
  Block,
  DocumentAst,
  Inline,
  ParagraphRole,
} from "@stll/legal-ast/document-ast";
import { plainTextOf } from "@stll/legal-ast/document-ast";
import {
  type PdfPrintedLine,
  readPdfLineJoins,
} from "@stll/legal-ast/hard-wrapped-lines";
import {
  rewriteInlineWhitespace,
  stripInlinePrefix,
  stripInlineSuffix,
} from "@stll/legal-ast/inline-line";
import { LINE_JOIN } from "@stll/legal-ast/line-wrap";
import { isPageDocketHeader } from "@stll/legal-ast/page-furniture";
import {
  PRINTED_LABEL_KIND,
  printedLabelOpensParagraph,
  readPrintedLabel,
} from "@stll/legal-ast/printed-paragraph-labels";
import {
  isSkDecisionTitle,
  isSkHoldingMarker,
  isSkInstructionMarker,
  isSkOpeningFormula,
  isSkPortalMetadataRow,
  isSkReasoningMarker,
  isSkReasoningTitle,
  isSkStandaloneInstructionMarker,
  SK_CLOSING_RE,
  SK_JUDGE_TITLE_RE,
  skSectionHeading,
  skTitleFormulaStart,
} from "@stll/legal-ast/slovak-document-roles";
import type { SkDocumentSection } from "@stll/legal-ast/slovak-document-roles";
import { collapsePrintedSpacing, printedWordGap } from "@stll/text-normalize";

// ── Public API ─────────────────────────────────────────────

/** A page's running header, with the page it was printed on, from 1. */
type SkPageHeader = { readonly pageNumber: number; readonly text: string };

/** The printed lines the parser keeps out of the text, each as printed. */
export type SkOmittedLines = {
  /** The portal's table on the first page. */
  readonly metadataRows: readonly string[];
  /** The running headers, in page order. */
  readonly pageHeaders: readonly SkPageHeader[];
};

export const NO_SK_OMITTED_LINES: SkOmittedLines = {
  metadataRows: [],
  pageHeaders: [],
};

type ParseSkDecisionInput = {
  /** Raw PDF bytes. */
  pdfBytes: Uint8Array;
  caseNumber: string;
  ecli: string | undefined;
  court: string;
  decisionDate: string | undefined;
  decisionType: string | undefined;
  onOmittedLines?: (omitted: SkOmittedLines) => void;
  /** Override for source.system in the AST. */
  sourceSystem?: string;
};

type ParseSkDecisionOutput = {
  documentAst: DocumentAst;
  fulltext: string;
};

type PdfLine = PdfPrintedLine & {
  text: string;
  segments: PdfSegment[];
  /** Every word on the line is bold: the line is set as a heading. */
  bold: boolean;
  fontSize: number;
  /** 0-based page index from PDF extraction. */
  pageIndex: number;
  /** PDF coordinates, used to retain the publisher's blank paragraph lines. */
  position?: { y: number; height: number };
};

/** Only document input errors may park a decision during backfill. */
export const isUnreadablePdfError = (
  error: unknown,
): error is Error & { cause: UnreadableCourtPdfError } =>
  error instanceof Error && error.cause instanceof UnreadableCourtPdfError;

export const parseSkDecisionPdf = async (
  input: ParseSkDecisionInput,
): Promise<ParseSkDecisionOutput> => {
  const lines = await extractLines(input.pdfBytes);
  const blocks = courtParagraphNumbers(
    buildSkDecisionPdfBlocks({
      lines,
      metadata: input,
      onOmittedLines: input.onOmittedLines,
    }),
    { parser: "sk-courts", caseNumber: input.caseNumber },
  );

  // Metadata may title extracted content, but cannot manufacture a document.
  const hasTitle = blocks.some(
    (b) => b.type === "heading" && b.role === "decision-title",
  );
  if (blocks.length > 0 && !hasTitle && input.decisionType) {
    const title =
      input.decisionType.charAt(0).toUpperCase() + input.decisionType.slice(1);
    blocks.unshift({
      id: "b0",
      anchorId: "h-title",
      type: "heading",
      level: 1,
      role: "decision-title",
      inlines: [{ type: "text", text: title }],
      plainText: title,
    });
  }

  const fulltext = blocks
    .flatMap((b) => (b.plainText ? [b.plainText] : []))
    .join("\n\n");

  const ast: DocumentAst = {
    version: 1,
    source: {
      system: input.sourceSystem ?? "obcan.justice.sk",
      documentId: input.caseNumber,
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: input.caseNumber,
      ecli: input.ecli ?? null,
      court: input.court,
      decisionDate: input.decisionDate ?? null,
      decisionType: input.decisionType ?? null,
      keywords: [],
      statutes: [],
    },
    blocks,
  };

  return { documentAst: ast, fulltext };
};

// ── PDF extraction ────────────────────────────────────────

/** Placeholder text for redacted (anonymized) spans. */
const ANONYMIZED_PLACEHOLDER = "anonymizované";

/**
 * Extract lines from all PDF pages using Darkline.
 * Each line carries text, bold flag, font size, and
 * segments with anonymization markers for redaction gaps.
 */
const extractLines = async (pdfBytes: Uint8Array): Promise<PdfLine[]> => {
  const pages = await readPdfTextPages(pdfBytes);
  const lines: PdfLine[] = [];

  for (const [pageIdx, result] of pages.entries()) {
    // Detect left margin from most common line start X.
    const leftMargin = detectLeftMargin(result.lines);

    for (const line of result.lines) {
      // Build per-span segments with bold info and
      // redaction gap detection.
      const segments = buildSpanSegments(
        line.spans,
        { ...line.bbox, text: line.text },
        leftMargin,
      );
      if (segments.length === 0) {
        continue;
      }

      // The line as structure detection reads it. The segments keep the
      // gaps as printed, so the paragraph they join into is read once over
      // its line breaks (see `readLetterSpacing`).
      const text = collapsePrintedSpacing(
        segments.map((segment) => segment.text).join(" "),
      ).trim();
      if (!text) {
        continue;
      }

      const primarySpan = line.spans[0];
      const fontSize = primarySpan?.fontSize ?? 10;

      lines.push({
        text,
        segments,
        bold: isBoldLine(line.spans),
        fontSize,
        pageIndex: pageIdx,
        layout: { ...line.bbox, pageIndex: pageIdx },
        position: { y: line.bbox.y, height: line.bbox.height },
      });
    }
  }

  return lines;
};

/**
 * Whether a line is set in bold: its words are, not only the number, date or
 * amount it opens with. Punctuation carries no weight a reader sees.
 */
const isBoldLine = (spans: readonly PdfSpan[]): boolean =>
  spans.some(({ text }) => /\p{L}/u.test(text)) &&
  spans.every(
    ({ fontName, text }) => isBoldFont(fontName) || !/[\p{L}\p{N}]/u.test(text),
  );

type PdfTextLine = {
  spans: PdfSpan[];
  bbox: { x: number; width: number };
};

/**
 * Detect the most common left margin on a page.
 * Most body text lines start at the same X position;
 * lines starting further right have leading redaction.
 */
const detectLeftMargin = (lines: readonly PdfTextLine[]): number => {
  const xCounts = new Map<number, number>();
  for (const line of lines) {
    if (line.spans.length === 0) {
      continue;
    }
    // Round to integer to group similar positions
    const x = Math.round(line.bbox.x);
    xCounts.set(x, (xCounts.get(x) ?? 0) + 1);
  }
  let bestX = 70; // reasonable default
  let bestCount = 0;
  for (const [x, count] of xCounts) {
    if (count > bestCount) {
      bestX = x;
      bestCount = count;
    }
  }
  return bestX;
};

/**
 * Minimum gap (in points) for redaction detection.
 * SK ÚS PDFs redact names with black rectangles that
 * Darkline renders as missing text or large
 * whitespace spans.
 */
const REDACTION_MIN_GAP = 50;

/**
 * Build segments from individual PDF spans, preserving
 * per-span bold info and detecting redaction gaps.
 *
 * Each non-whitespace span becomes a segment with its own
 * bold flag. Consecutive spans with the same bold state
 * are merged to reduce fragment count.
 *
 * Redaction detection:
 * 1. Leading gap: line starts far from left margin AND
 *    begins with punctuation (continuation after redaction)
 * 2. Trailing whitespace: wide empty span at line end
 */
type LineBbox = {
  x: number;
  width: number;
  text: string;
};

const buildSpanSegments = (
  spans: PdfSpan[],
  lineBbox: LineBbox,
  leftMargin: number,
): PdfSegment[] => {
  if (spans.length === 0) {
    return [];
  }

  const segments: PdfSegment[] = [];

  // 1. Leading redaction gap
  const firstTextSpan = spans.find((s) => normalizeSpanText(s.text) !== "");
  if (firstTextSpan) {
    const firstText = normalizeSpanText(firstTextSpan.text);
    const leadingGap = lineBbox.x - leftMargin;
    const startsWithContinuation = /^[,;.)\s]/u.test(firstText);
    if (leadingGap > REDACTION_MIN_GAP && startsWithContinuation) {
      segments.push({
        text: ANONYMIZED_PLACEHOLDER,
        anonymized: true,
      });
    }
  }

  // 2. Build per-span segments with bold info.
  //    Use line.text (properly joined by Darkline)
  //    for content, and map character offsets to spans
  //    for bold detection. Building text from individual
  //    spans breaks words that Darkline splits across
  //    multiple spans (e.g., "N" + "apadnuté").
  // The gaps stay as the page sets them until each segment is cleaned: a
  // wider gap is the word boundary between two letter-spaced words.
  const lineText = lineBbox.text.trim();
  if (lineText) {
    // Build a bold map: for each char offset, is it bold?
    // Walk spans and line text in parallel.
    const boldRanges = buildBoldRanges(spans, lineText);

    for (const range of boldRanges) {
      const chunk = lineText.slice(range.start, range.end);
      const text = chunk.trim();
      if (!text) {
        continue;
      }
      // Font ranges give the gap to the preceding style. The inline
      // builder adds one blank at each seam, so retain one more for a
      // word boundary until readLetterSpacing has read the whole line.
      const seg: PdfSegment = {
        text: /\s\s$|\u00a0$/u.test(chunk) ? `${text} ` : text,
      };
      if (range.bold) {
        seg.bold = true;
      }
      segments.push(seg);
    }
  }

  // 3. Trailing redaction: wide whitespace at end
  const totalTextLen = segments
    .filter((s) => !s.anonymized)
    .reduce((sum, s) => sum + s.text.trimEnd().length, 0);
  if (spans.length > 0 && totalTextLen >= 30) {
    const lastSpan = spans.at(-1);
    if (
      lastSpan &&
      !lastSpan.text.trim() &&
      lastSpan.bbox.width > REDACTION_MIN_GAP
    ) {
      segments.push({
        text: ANONYMIZED_PLACEHOLDER,
        anonymized: true,
      });
    }
  }

  return segments;
};

/**
 * PDF text extraction gives one entry per visual line (page
 * wrap). Merge consecutive lines that are continuations of
 * the same paragraph: same font, same bold, not a structural
 * marker (numbered item, section heading, title).
 */
/** A line set larger than this is the decision title. */
const TITLE_FONT_SIZE = 14;
const PARAGRAPH_GAP_LINE_HEIGHTS = 1.5;
const FONT_LINE_HEIGHT_RATIO = 1.25;

/** The heading of the reasons, with its colon or as a bold title without it. */
const opensReasoning = ({
  bold,
  segments,
  text,
}: Pick<PdfLine, "bold" | "segments" | "text">): boolean =>
  isSkReasoningMarker(text) ||
  // The segments keep the letter spacing `text` has already closed up.
  (bold && isSkReasoningTitle(segments.map((part) => part.text).join(" ")));

/**
 * Whether a line opens in bold, whatever follows: a marker or a numeral
 * printed bold before plain text (`Poučenie: Proti …`, `1. Žalobca …`). It
 * proves nothing by itself, only that a recognized marker is printed as one.
 */
const opensBold = ({
  bold,
  segments,
}: Pick<PdfLine, "bold" | "segments">): boolean =>
  bold || segments.at(0)?.bold === true;

/** Whether a line is a heading of its own, whose text the next cannot join. */
const standsAlone = (line: PdfLine, section: Section): boolean =>
  line.bold ||
  (opensBold(line) &&
    (isSkHoldingMarker(line.text) ||
      isSkReasoningMarker(line.text) ||
      isSkStandaloneInstructionMarker(line.text) ||
      skSectionHeading(line.text, section) !== null));

function isStructuralStart(
  line: PdfLine,
  above: string | undefined,
  section: Section,
): boolean {
  if (line.fontSize > TITLE_FONT_SIZE) {
    return true; // title
  }
  if (opensBold(line) && skSectionHeading(line.text, section) !== null) {
    return true;
  }
  // A printed label opens a paragraph where the shared grammar says. A dash
  // also needs the layout (a full line above it goes on a name), which the
  // line-wrap reader weighs.
  if (
    readPrintedLabel(line.text)?.kind !== PRINTED_LABEL_KIND.BULLET &&
    printedLabelOpensParagraph({ above, line: line.text })
  ) {
    return true;
  }
  if (
    isSkHoldingMarker(line.text) ||
    opensReasoning(line) ||
    isSkInstructionMarker(line.text)
  ) {
    return true;
  }
  if (isSkDecisionTitle(line.text) || isSkOpeningFormula(line.text)) {
    return true;
  }
  // Closing formula and signature always start a new block
  if (SK_CLOSING_RE.test(line.text)) {
    return true;
  }
  if (SK_JUDGE_TITLE_RE.test(line.text)) {
    return true;
  }
  return false;
}

/**
 * Whether each line continues the sentence of the line before it, as the
 * shared line-wrap reader decides: the line above was full, ended by the
 * layout inside a sentence, as in `dňa` / `2. júla 2014` or `exekútora` /
 * `JUDr. A. B.`. A printed label (`2.`, `5.5.`, `a)`, `-`) opens a paragraph
 * where the shared label grammar says: not inside a date wrapped after its
 * day, not after a word its number belongs to (`v bode`). Whether a
 * continued line still opens a signature is `continuesPastStart`'s call.
 * Section markers and the title are not running prose, so they neither
 * count toward the page's line width nor continue anything. Ordinary bold
 * emphasis remains prose.
 */
const sentenceContinuations = (lines: readonly PdfLine[]) =>
  readPdfLineJoins(
    lines.map((line) => {
      if (
        line.fontSize > TITLE_FONT_SIZE ||
        isSkHoldingMarker(line.text) ||
        opensReasoning(line) ||
        isSkInstructionMarker(line.text)
      ) {
        return null;
      }
      return line;
    }),
  );

/**
 * Whether a structural-looking line the line-wrap reader continues opens
 * nothing after all: an academic title is a wrapped sentence's next word
 * (`exekútora` / `JUDr. A. B.`), unless the paragraph above is the closing
 * formula or a signature, after which a title opens the next signature.
 */
const continuesPastStart = (line: PdfLine, afterSignatures: boolean): boolean =>
  !afterSignatures && SK_JUDGE_TITLE_RE.test(line.text);

type ParagraphGapOptions = {
  previous: PdfLine | undefined;
  current: PdfLine;
};

const hasParagraphGap = ({
  previous,
  current,
}: ParagraphGapOptions): boolean => {
  if (
    previous?.pageIndex !== current.pageIndex ||
    previous.position === undefined ||
    current.position === undefined
  ) {
    return false;
  }
  // PDF y runs upwards. A blank line separates paragraphs on the same
  // page; a page turn alone says nothing about a paragraph boundary.
  // Font metrics bound ordinary leading: paragraph gaps must not enlarge
  // their own threshold when short paragraphs dominate the document.
  return (
    previous.position.y - current.position.y >
    Math.max(
      previous.position.height,
      current.position.height,
      FONT_LINE_HEIGHT_RATIO * Math.max(previous.fontSize, current.fontSize),
    ) *
      PARAGRAPH_GAP_LINE_HEIGHTS
  );
};

type ReaderBreakOptions = ParagraphGapOptions & {
  join: ReturnType<typeof sentenceContinuations>[number] | undefined;
};

/**
 * The shared PDF reader's break is layout evidence (pitch, margins, short
 * final lines). Without page geometry on both lines its text-only fallback
 * cannot end a paragraph that the font-metric gap continues.
 */
const readerEndsParagraph = ({
  previous,
  current,
  join,
}: ReaderBreakOptions): boolean =>
  previous?.layout !== undefined &&
  current.layout !== undefined &&
  join === LINE_JOIN.BREAK;

type AppendWrappedLineOptions = { paragraph: PdfLine; line: PdfLine };

const appendWrappedLine = ({
  paragraph,
  line,
}: AppendWrappedLineOptions): void => {
  // A wrap between two tracked runs parts words. A lone letter
  // on either side can continue across the wrap (j / e).
  const last = paragraph.segments.at(-1);
  const first = line.segments.at(0);
  if (last && first && printedWordGap(last.text, first.text) === "  ") {
    paragraph.segments[paragraph.segments.length - 1] = {
      ...last,
      text: `${last.text} `,
    };
  }
  paragraph.text += ` ${line.text}`;
  pushEach(paragraph.segments, line.segments);
  paragraph.pageIndex = line.pageIndex;
};

const mergeWrappedLines = (lines: readonly PdfLine[]): PdfLine[] => {
  const merged: PdfLine[] = [];
  const continuations = sentenceContinuations(lines);
  let section: Section = "preamble";
  /** Whether the paragraph being built is the closing formula or a signature. */
  let inSignatures = false;
  /** Whether the paragraph being built is a heading of its own. */
  let afterHeading = false;

  // parser-output-unchanged: indexed loop preserves identical line merging
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines.at(index);
    if (line === undefined) {
      continue;
    }
    if (opensBold(line) && isSkHoldingMarker(line.text)) {
      section = "holding";
    }
    if (opensBold(line) && opensReasoning(line)) {
      section = "reasoning";
    }
    if (opensBold(line) && isSkInstructionMarker(line.text)) {
      section = "instruction";
    }
    if (section === "instruction" && SK_CLOSING_RE.test(line.text)) {
      section = "closing";
    }
    const prev = merged.at(-1);
    // `lines[-1]` is undefined, so the first line never opens on a gap.
    const paragraphGap = hasParagraphGap({
      previous: lines[index - 1],
      current: line,
    });

    // Start a new paragraph if:
    // - first line
    // - bold changed
    // - font size changed
    // - line is a structural start (numbered, section marker), unless
    //   it continues the previous line's sentence (`continuesPastStart`)
    // - previous line was a heading (section markers are standalone)
    // Font size tolerance: Darkline may report
    // slightly different sizes across pages (e.g., 10.0
    // vs 9.98) due to PDF matrix rounding.
    const fontSizeChanged =
      Math.abs(line.fontSize - (prev?.fontSize ?? 0)) > 0.5;
    const structuralStart =
      isStructuralStart(line, lines[index - 1]?.text, section) &&
      !(
        continuations[index] !== LINE_JOIN.BREAK &&
        continuesPastStart(line, inSignatures)
      );

    // SK ÚS PDFs sometimes bold a short continuation
    // (e.g., "zrušuje.", "1 014,41 eur ...") that belongs
    // to the preceding non-bold paragraph. Allow merging
    // when: prev is non-bold, current is bold but not a
    // section marker. This preserves the prev.bold rule
    // that prevents merging after section headings.
    const boldContinuation =
      prev && !prev.bold && line.bold && !fontSizeChanged && !structuralStart;

    const startNew =
      !prev ||
      (line.bold !== prev.bold && !boldContinuation) ||
      fontSizeChanged ||
      paragraphGap ||
      structuralStart ||
      afterHeading ||
      readerEndsParagraph({
        previous: lines[index - 1],
        current: line,
        join: continuations[index],
      });

    if (startNew) {
      merged.push({
        ...line,
        segments: [...line.segments],
      });
      afterHeading = standsAlone(line, section);
      inSignatures =
        SK_CLOSING_RE.test(line.text) ||
        (inSignatures && SK_JUDGE_TITLE_RE.test(line.text));
    } else {
      appendWrappedLine({ paragraph: prev, line });
    }
  }

  return merged;
};

// ── Header stripping ──────────────────────────────────────

type BuildSkDecisionPdfBlocksOptions = {
  lines: readonly PdfLine[];
  metadata: Pick<ParseSkDecisionInput, "court" | "caseNumber" | "ecli">;
  onOmittedLines?: ParseSkDecisionInput["onOmittedLines"];
};

type PageHeaderSplit = { lines: PdfLine[]; pageHeaders: SkPageHeader[] };

/** Take each page's running header off before its lines join a paragraph. */
const withoutPageHeaders = (
  printed: readonly PdfLine[],
  docket: string,
): PageHeaderSplit => {
  const lines: PdfLine[] = [];
  const pageHeaders: SkPageHeader[] = [];
  let pageIndex: number | undefined;
  for (const line of printed) {
    const pageNumber = line.pageIndex + 1;
    const opensPage = line.pageIndex !== pageIndex;
    pageIndex = line.pageIndex;
    if (
      opensPage &&
      isPageDocketHeader({ text: line.text, pageNumber, docket })
    ) {
      pageHeaders.push({ pageNumber, text: line.text });
    } else {
      lines.push(line);
    }
  }
  return { lines, pageHeaders };
};

/** Match a whole extracted line against metadata before merging can append body text. */
export const buildSkDecisionPdfBlocks = ({
  lines: printedLines,
  metadata,
  onOmittedLines,
}: BuildSkDecisionPdfBlocksOptions): Block[] => {
  const { lines, pageHeaders } = withoutPageHeaders(
    printedLines,
    metadata.caseNumber,
  );
  let metadataRows: readonly string[] = [];
  const repeatedHeaders = new Set([
    `Súd: ${metadata.court}`,
    `Spisová značka: ${metadata.caseNumber}`,
  ]);
  const ecliHeader = metadata.ecli ? `ECLI: ${metadata.ecli}` : undefined;
  if (ecliHeader !== undefined) {
    repeatedHeaders.add(ecliHeader);
  }
  // The publisher's first-page metadata table is bounded by court/docket
  // and ECLI. Strip the intervening labelled rows only inside that table,
  // never a matching phrase in the decision body or an unknown header row.
  // Without an ECLI the table has no known end, so nothing is stripped.
  const tableEnd =
    ecliHeader === undefined
      ? -1
      : lines.findIndex((line) => line.text.trim() === ecliHeader);
  const table = lines.slice(0, tableEnd + 1);
  const metadataRow =
    /^(?:Identifikačné číslo súdneho spisu: \d+|Dátum vydania rozhodnutia: \d{1,2}\.\s*\d{1,2}\.\s*\d{4}|Meno a priezvisko sudcu, VSÚ: .+)$/u;
  let firstBodyLine = 0;
  if (
    table.at(0)?.text.trim() === `Súd: ${metadata.court}` &&
    table.at(1)?.text.trim() === `Spisová značka: ${metadata.caseNumber}` &&
    table.every(
      (line) =>
        line.pageIndex === 0 &&
        (repeatedHeaders.has(line.text.trim()) ||
          metadataRow.test(line.text.trim())),
    )
  ) {
    firstBodyLine = table.length;
    metadataRows = table.map((line) => line.text.trim());
  }
  onOmittedLines?.({ metadataRows, pageHeaders });
  while (
    firstBodyLine < lines.length &&
    repeatedHeaders.has(lines.at(firstBodyLine)?.text.trim() ?? "")
  ) {
    firstBodyLine++;
  }
  // Other digits at page boundaries can be amounts or numbered points; only
  // the header that names the page and the docket is known to be the page's.
  return classifyLines(
    mergeWrappedLines(lines.slice(firstBodyLine)).map(readLetterSpacing),
  );
};

// ── Classification ────────────────────────────────────────

const createIdGenerator = (): (() => string) => {
  let counter = 0;
  return () => `b${++counter}`;
};

const boldInline = (text: string): Inline[] => [
  { type: "bold", children: [{ type: "text", text }] },
];

type Section = SkDocumentSection;

/** A paragraph's lines joined, with the inlines it reads as. */
type ReadPdfLine = PdfLine & { inlines: Inline[] };

type AppendDecisionTitleOptions = {
  blocks: Block[];
  line: ReadPdfLine;
  makeId: () => string;
  makeAnchor: (anchor: string) => string;
};

const appendDecisionTitle = ({
  blocks,
  line,
  makeId,
  makeAnchor,
}: AppendDecisionTitleOptions): void => {
  const previous = blocks.at(-1);
  if (previous?.type === "heading" && previous.role === "decision-title") {
    const gap = printedWordGap(previous.plainText, line.text);
    previous.plainText += gap + line.text;
    previous.inlines.push({ type: "text", text: gap });
    pushEach(previous.inlines, line.inlines);
    return;
  }
  blocks.push({
    id: makeId(),
    anchorId: makeAnchor("h-title"),
    type: "heading",
    level: 1,
    role: "decision-title",
    inlines: line.inlines,
    plainText: line.text,
  });
};

/**
 * A paragraph read through the letter-spacing owner once its lines are
 * joined, so a spaced word broken over a line reads whole, and its runs of
 * spaces squeezed. The paragraph's text is what its inlines read.
 */
const readLetterSpacing = (line: PdfLine): ReadPdfLine => {
  const inlines = rewriteInlineWhitespace(
    segmentsToInlines(line.segments),
    collapsePrintedSpacing,
  );
  return { ...line, inlines, text: plainTextOf(inlines).trim() };
};

/**
 * Read the formula off a title it was set in one run with: the title keeps
 * its words, and the formula follows as the court's opening words, each with
 * the inline formatting it was printed in.
 */
const separateOpeningFormula = ({
  blocks,
  makeId,
  makeAnchor,
}: Omit<AppendDecisionTitleOptions, "line">): void => {
  const title = blocks.at(-1);
  if (title?.type !== "heading" || title.role !== "decision-title") {
    return;
  }
  const text = plainTextOf(title.inlines);
  const start = skTitleFormulaStart(text);
  if (start === undefined) {
    return;
  }
  const formulaInlines = stripInlinePrefix(title.inlines, start);
  title.inlines = stripInlineSuffix(title.inlines, text.length - start);
  title.plainText = plainTextOf(title.inlines).trim();
  blocks.push({
    id: makeId(),
    anchorId: makeAnchor("p-formula"),
    type: "paragraph",
    role: "opening-formula",
    inlines: formulaInlines,
    plainText: plainTextOf(formulaInlines).trim(),
  });
};

/**
 * A plain paragraph's role by its section: the holding's, the portal's
 * metadata box as front matter (one role for every row, kept as printed and
 * never the decision's body), and the opening paragraph's intro.
 */
const paragraphRoleOf = (
  section: Section,
  text: string,
  blocks: readonly Block[],
): ParagraphRole | undefined => {
  if (section === "holding") {
    return "holding";
  }
  if (section !== "preamble") {
    return undefined;
  }
  if (isSkPortalMetadataRow(text)) {
    return "front-matter";
  }
  return blocks.length <= 1 ? "intro" : undefined;
};

/**
 * Classify extracted PDF lines into AST blocks.
 *
 * Bold and font size come directly from PDF font metadata;
 * no heuristic regex splitting needed.
 */
const classifyLines = (lines: readonly ReadPdfLine[]): Block[] => {
  const makeId = createIdGenerator();
  let blockCount = 0;
  const blocks: Block[] = [];
  const makeAnchor = createBlockAnchorAllocator();
  let section: Section = "preamble";

  for (const line of lines) {
    const { text, bold, fontSize } = line;
    const boldOpening = opensBold(line);

    // The formula the court decides under is set in the title's type but
    // is the court's opening words, not part of the title.
    if (section === "preamble" && isSkOpeningFormula(text)) {
      blocks.push({
        id: makeId(),
        anchorId: makeAnchor(`p${++blockCount}`),
        type: "paragraph",
        role: "opening-formula",
        inlines: line.inlines,
        plainText: text,
      });
      continue;
    }

    // Decision title: large font or matching decision type
    if (
      section === "preamble" &&
      (fontSize > TITLE_FONT_SIZE || isSkDecisionTitle(text))
    ) {
      appendDecisionTitle({ blocks, line, makeId, makeAnchor });
      separateOpeningFormula({ blocks, makeId, makeAnchor });
      continue;
    }

    // Bold section markers (rozhodol, odôvodnenie, poučenie)
    if (boldOpening && isSkHoldingMarker(text)) {
      section = "holding";
      blocks.push({
        id: makeId(),
        anchorId: makeAnchor("h-holding"),
        type: "heading",
        level: 2,
        role: "section-heading",
        inlines: boldInline(text),
        plainText: text,
      });
      continue;
    }

    if (boldOpening && opensReasoning(line)) {
      section = "reasoning";
      blocks.push({
        id: makeId(),
        anchorId: makeAnchor("h-reasoning"),
        type: "heading",
        level: 2,
        role: "section-heading",
        inlines: boldInline(text),
        plainText: text,
      });
      continue;
    }

    if (boldOpening && isSkInstructionMarker(text)) {
      section = "instruction";
      const isStandalone = isSkStandaloneInstructionMarker(text);
      if (isStandalone) {
        blocks.push({
          id: makeId(),
          anchorId: makeAnchor("h-instruction"),
          type: "heading",
          level: 2,
          role: "section-heading",
          inlines: boldInline(text),
          plainText: text,
        });
      } else {
        // Inline "Poučenie:" with body text following
        // (common in SK ÚS PDFs). Emit as paragraph.
        blocks.push({
          id: makeId(),
          anchorId: makeAnchor(`p${++blockCount}`),
          type: "paragraph",
          inlines: line.inlines,
          plainText: text,
        });
      }
      continue;
    }

    // Closing formula and judge signature only apply after
    // the instruction (poučenie) section. Judge titles like
    // JUDr., Mgr. appear in intro text (senate composition)
    // and must not be classified as signatures there.
    if (section === "instruction" && SK_CLOSING_RE.test(text)) {
      section = "closing";
      blocks.push({
        id: makeId(),
        anchorId: makeAnchor(`p${++blockCount}`),
        type: "paragraph",
        role: "closing",
        inlines: line.inlines,
        plainText: text,
      });
      continue;
    }

    // After the closing formula, retain all signature material.
    if (section === "closing") {
      blocks.push({
        id: makeId(),
        anchorId: makeAnchor(`p${++blockCount}`),
        type: "paragraph",
        role: "signature",
        inlines: line.inlines,
        plainText: text,
      });
      continue;
    }

    if (section === "instruction" && SK_JUDGE_TITLE_RE.test(text)) {
      blocks.push({
        id: makeId(),
        anchorId: makeAnchor(`p${++blockCount}`),
        type: "paragraph",
        role: "signature",
        inlines: line.inlines,
        plainText: text,
      });
      continue;
    }

    const sectionHeading = boldOpening ? skSectionHeading(text, section) : null;
    if (sectionHeading !== null) {
      blocks.push({
        id: makeId(),
        anchorId: makeAnchor(`p${++blockCount}`),
        type: "heading",
        level: sectionHeading.level,
        inlines: line.inlines,
        plainText: text,
      });
      continue;
    }

    // Short bold line after a Roman numeral heading is a
    // sub-section title (e.g., "Ústavná sťažnosť",
    // "Argumentácia sťažovateľa"). Center it as h3.
    const prevBlock = blocks.at(-1);
    if (
      section === "reasoning" &&
      bold &&
      text.length < 80 &&
      prevBlock?.type === "heading" &&
      prevBlock.level === 3
    ) {
      blocks.push({
        id: makeId(),
        anchorId: makeAnchor(`p${++blockCount}`),
        type: "heading",
        level: 3,
        inlines: line.inlines,
        plainText: text,
      });
      continue;
    }

    // Regular paragraph with section-appropriate role
    const inlines = line.inlines;

    const block: Block = {
      id: makeId(),
      anchorId: makeAnchor(`p${++blockCount}`),
      type: "paragraph",
      inlines,
      plainText: text,
    };

    const role = paragraphRoleOf(section, text, blocks);
    if (role !== undefined) {
      block.role = role;
    }

    blocks.push(block);
  }

  return blocks;
};
