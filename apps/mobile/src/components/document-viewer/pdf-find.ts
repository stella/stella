import type { PdfTextBox } from "@stll/api-contract/pdf-page-lines";
import { findSearchMatchRanges } from "@stll/text-normalize";

export const PDF_FIND_LIMIT = 200;

type PageLine = PdfTextBox & { text: string };

export type PdfHit = {
  page: number;
  boxes: readonly PdfTextBox[];
};

type PageMatchesOptions = {
  page: number;
  pageWidth: number;
  lines: readonly PageLine[];
  query: string;
  remaining: number;
};

/** Keep offsets in the original UTF-16 text, even when folding changes its length. */
export const pageMatches = ({
  page,
  pageWidth,
  lines,
  query,
  remaining,
}: PageMatchesOptions): PdfHit[] => {
  let text = "";
  const spans: { start: number; end: number; line: PageLine }[] = [];
  for (const line of lines) {
    const words = line.text.trim().replaceAll(/\s+/gu, " ");
    if (words.length === 0) {
      continue;
    }
    if (text.length > 0) {
      text += " ";
    }
    const start = text.length;
    text += words;
    spans.push({ start, end: text.length, line });
  }
  // Ask for one extra hit to distinguish a full result from a truncated one.
  const ranges = findSearchMatchRanges(text, query.replaceAll(/\s+/gu, " "), {
    maxMatches: remaining + 1,
  });
  let first = 0;
  return ranges.map(({ start, end }) => {
    let span = spans.at(first);
    while (span !== undefined && span.end <= start) {
      first += 1;
      span = spans.at(first);
    }
    const boxes = [];
    let i = first;
    while (span !== undefined && span.start < end) {
      const { x, y, width, height } = span.line;
      // Both axes scale with the displayed width, including on rotated pages.
      boxes.push({
        x: x / pageWidth,
        y: y / pageWidth,
        width: width / pageWidth,
        height: height / pageWidth,
      });
      i += 1;
      span = spans.at(i);
    }
    return { page, boxes };
  });
};

export const pdfHitIndex = ({
  step,
  total,
}: {
  step: number;
  total: number;
}) => (total === 0 ? 0 : ((step % total) + total) % total);
