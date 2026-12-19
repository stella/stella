// parser-output-unchanged: the text-layer read moved here unchanged from the pl-sn and sk-courts readers: the same load, the same pages, the same extraction.
/**
 * Shared utilities for parsers using libpdf/core.
 *
 * libpdf/core extracts PDF text with per-span font info
 * (bold, size, position). This module is the one place a
 * court parser reads a PDF's text layer
 * (`scripts/ownership/court-pdf-text-layer.ts`); its helpers
 * handle common quirks: non-breaking spaces, word-splitting
 * across spans, and bold range mapping.
 */

import { PDF } from "@libpdf/core";

// parser-output-unchanged: imports the document AST from its package owner
import type { Inline } from "@stll/legal-ast/document-ast";

/** One page's text layer: its lines with spans, fonts and positions. */
export type PdfTextPage = ReturnType<
  ReturnType<PDF["getPages"]>[number]["extractText"]
>;

export type PdfTextLine = PdfTextPage["lines"][number];
type PdfTextSpan = PdfTextLine["spans"][number];
type PdfTextChar = PdfTextSpan["chars"][number];

/**
 * Letters set this far apart, as a share of the font size, are letter-spaced
 * (tracked); text set solid keeps its letters within a few hundredths.
 */
const TRACKED_GAP_EM = 0.1;
/** How much wider than the tracking a gap must be to part two words. */
const WORD_GAP_EM = 0.05;

const isBlank = (char: PdfTextChar) => char.char.trim() === "";
const LETTER = /^\p{L}\p{M}*$/u;

/** The ink gap from one glyph to the next, in reading order. */
const gapBetween = (left: PdfTextChar, right: PdfTextChar) =>
  right.bbox.x - (left.bbox.x + left.bbox.width);

/**
 * The blank glyphs a line's geometry does not support, by identity.
 *
 * Some producers set letter-spaced type with a space glyph after some letters
 * (the ones drawn from a second font, such as accented ones), at a position
 * inside or right after that letter, while the page shows every letter the
 * same distance apart. Ordered by position, those spaces stand where the page
 * prints no word gap, and two of them read as a wide gap that parts a word
 * (`Odů  vodně  ní`). A blank between two letters is therefore read from the
 * page: when the ink gap it sits in is no wider than the tracking of the
 * letters on both sides of it, it separates no words, and it takes the
 * separator those letters have (none, or the one space libpdf gives a wide
 * tracking). A real word gap is a space wider than the tracking, so words
 * stay apart.
 */
const untrackedBlanks = (chars: readonly PdfTextChar[]) => {
  const dropped = new Set<PdfTextChar>();
  // Each letter with the blanks that follow it up to the next letter.
  const ink = chars.flatMap((char, index) =>
    isBlank(char) ? [] : [{ char, index }],
  );
  const blanksAfter = (at: number) => {
    const here = ink[at];
    const next = ink[at + 1];
    return here === undefined || next === undefined
      ? []
      : chars.slice(here.index + 1, next.index);
  };
  for (let at = 1; at + 2 < ink.length; at += 1) {
    const [before, left, right, after] = ink.slice(at - 1, at + 3);
    const blanks = blanksAfter(at);
    if (
      before === undefined ||
      left === undefined ||
      right === undefined ||
      after === undefined ||
      blanks.length === 0
    ) {
      continue;
    }
    const em = (left.char.fontSize + right.char.fontSize) / 2;
    const leftTracking = gapBetween(before.char, left.char);
    const rightTracking = gapBetween(right.char, after.char);
    const blanksBefore = blanksAfter(at - 1).length;
    const blanksBeyond = blanksAfter(at + 1).length;
    // Letter-spaced type tracks every letter alike: the letters on both sides
    // are tracked the same, with the same separator (none, or libpdf's one
    // space), and the gap in question is no wider than that tracking.
    const tracked =
      em > 0 &&
      [before, left, right, after].every(
        ({ char }) => LETTER.test(char.char) && char.bbox.width > 0,
      ) &&
      blanksBefore === blanksBeyond &&
      blanksBefore <= 1 &&
      Math.min(leftTracking, rightTracking) >= TRACKED_GAP_EM * em &&
      Math.abs(leftTracking - rightTracking) <= WORD_GAP_EM * em;
    const gap = gapBetween(left.char, right.char);
    const kept = blanksBefore;
    // The evidence that these blanks are no gap: one is drawn over the
    // letter before it rather than after it.
    const inkEnd = left.char.bbox.x + left.char.bbox.width;
    const isMisplaced = ({ bbox }: PdfTextChar) =>
      bbox.x < inkEnd - WORD_GAP_EM * em;
    if (
      tracked &&
      blanks.some(isMisplaced) &&
      gap <= Math.min(leftTracking, rightTracking) + WORD_GAP_EM * em
    ) {
      // The separator kept is one drawn in the gap, not over the letter.
      const byPlace = [
        ...blanks.filter((blank) => !isMisplaced(blank)),
        ...blanks.filter(isMisplaced),
      ];
      for (const blank of byPlace.slice(kept)) {
        dropped.add(blank);
      }
    }
  }
  return dropped;
};

const withoutChars = (
  span: PdfTextSpan,
  dropped: ReadonlySet<PdfTextChar>,
): PdfTextSpan | undefined => {
  const chars = span.chars.filter((char) => !dropped.has(char));
  if (chars.length === span.chars.length) {
    return span;
  }
  const first = chars[0];
  if (first === undefined) {
    return undefined;
  }
  const x = Math.min(...chars.map((char) => char.bbox.x));
  const right = Math.max(...chars.map((char) => char.bbox.x + char.bbox.width));
  return {
    ...span,
    text: chars.map((char) => char.char).join(""),
    bbox: { ...span.bbox, x, width: right - x },
    chars,
  };
};

/** One text-layer line with its letter-spaced runs read by glyph position. */
export const readTrackedLine = (line: PdfTextLine): PdfTextLine => {
  const dropped = untrackedBlanks(line.spans.flatMap((span) => span.chars));
  if (dropped.size === 0) {
    return line;
  }
  const spans = line.spans.flatMap((span) => withoutChars(span, dropped) ?? []);
  return { ...line, spans, text: spans.map((span) => span.text).join("") };
};

const textPagesOf = (pdf: PDF): PdfTextPage[] =>
  pdf.getPages().map((page) => {
    const text = page.extractText();
    const lines = text.lines.map(readTrackedLine);
    return lines.every((line, index) => line === text.lines[index])
      ? text
      : { ...text, lines, text: lines.map((line) => line.text).join("\n") };
  });

/**
 * Every page's text layer, in page order, with letter-spaced runs read by
 * their glyph positions (see {@link untrackedBlanks}).
 */
export const readPdfTextPages = async (pdfBytes: Uint8Array) =>
  textPagesOf(await PDF.load(pdfBytes));

// parser-output-unchanged: All readers keep the same glyph and line extraction. Only ISIR reuses the loaded file after checking attachments.
export const readStandalonePdfTextPages = async (pdfBytes: Uint8Array) => {
  const pdf = await PDF.load(pdfBytes);
  return pdf.getAttachments().size > 0 ? null : textPagesOf(pdf);
};

// ── Types ────────────────────────────────────────────────

export type PdfSpan = {
  text: string;
  bbox: { x: number; width: number };
  fontSize: number;
  fontName: string;
};

type BoldRange = {
  start: number;
  end: number;
  bold: boolean;
};

type FontStyleRange = BoldRange & {
  italic: boolean;
};

// ── Text normalization ───────────────────────────────────

/**
 * Symbol and Wingdings Private-Use Area bullet codepoints emitted by PDF
 * fonts that map legacy symbol encodings into U+F000..U+F0FF.
 */
const PUA_BULLET_MAP: Record<string, string> = {
  "\uF02D": "–",
  "\uF076": "❖",
  "\uF0A7": "▪",
  "\uF0A8": "▫",
  "\uF0B7": "•",
  "\uF0FC": "✓",
};
const PUA_BULLET_RE = /[\uF02D\uF076\uF0A7\uF0A8\uF0B7\uF0FC]/gu;

/**
 * Normalize text from libpdf/core spans.
 *
 * - Replace \u00A0 (non-breaking space) with regular space.
 *   libpdf uses &nbsp; within lines, which prevents the
 *   browser from wrapping at natural word boundaries.
 * - Map Symbol/Wingdings Private-Use Area bullet codepoints to standard Unicode.
 * - Collapse multiple spaces to single.
 * - Trim whitespace.
 */
export const normalizeSpanText = (text: string): string =>
  text
    .replace(/\u00A0/gu, " ")
    .replace(PUA_BULLET_RE, (ch) => PUA_BULLET_MAP[ch] ?? ch)
    .replace(/ {2,}/gu, " ")
    .trim();

// ── Bold detection ───────────────────────────────────────

export const isBoldFont = (fontName: string): boolean =>
  /bold/iu.test(fontName);

/**
 * Map font emphasis from individual spans onto a line's text.
 *
 * libpdf/core assembles `line.text` from spans with proper
 * word joining. We walk spans in order and track character
 * offsets by finding each span's text within the remaining
 * line text. This avoids reconstructing text from spans
 * (which breaks words split across multiple spans, e.g.,
 * "N" + "apadnuté" → "Napadnuté").
 *
 * Returns an array of ranges, each with start/end offsets
 * and font-style flags. Consecutive ranges of the same style are merged.
 */
export const buildFontStyleRanges = (
  spans: readonly PdfSpan[],
  lineText: string,
): FontStyleRange[] => {
  const ranges: FontStyleRange[] = [];
  let offset = 0;

  for (const span of spans) {
    const text = span.text.replace(/\u00A0/gu, " ");
    if (!text.trim()) {
      continue;
    }

    const bold = isBoldFont(span.fontName);
    const italic = /italic|oblique/iu.test(span.fontName);

    // parser-output-unchanged: token scan matches identical span ranges without per-span RegExp compilation
    // Find this span's tokens in the remaining line text with any whitespace
    // separating adjacent tokens, without compiling a RegExp per span.
    const tokens = text.trim().split(/\s+/u);
    const firstToken = tokens.at(0);
    if (firstToken === undefined) {
      continue;
    }
    let start = -1;
    let end = -1;
    let searchFrom = offset;
    while (searchFrom <= lineText.length) {
      const candidateStart = lineText.indexOf(firstToken, searchFrom);
      if (candidateStart === -1) {
        break;
      }
      let cursor = candidateStart + firstToken.length;
      let matched = true;
      for (let i = 1; i < tokens.length; i += 1) {
        const token = tokens[i] ?? "";
        const wsStart = cursor;
        while (cursor < lineText.length && /\s/u.test(lineText[cursor] ?? "")) {
          cursor += 1;
        }
        if (cursor === wsStart || !lineText.startsWith(token, cursor)) {
          matched = false;
          break;
        }
        cursor += token.length;
      }
      if (matched) {
        start = candidateStart;
        end = cursor;
        break;
      }
      searchFrom = candidateStart + 1;
    }
    if (start === -1) {
      continue;
    }
    if (ranges.length === 0 && start > 0) {
      ranges.push({ start: 0, end: start, bold: false, italic: false });
    }

    // Merge only when both styles agree.
    const last = ranges.at(-1);
    if (last?.bold === bold && last.italic === italic) {
      last.end = end;
    } else {
      // Fill gaps with the preceding span's style.
      if (last && last.end < start) {
        last.end = start;
      }
      ranges.push({ start, end, bold, italic });
    }

    offset = end;
  }

  // Extend last range to end of line
  if (ranges.length > 0) {
    const lastRange = ranges.at(-1);
    if (lastRange) {
      lastRange.end = lineText.length;
    }
  } else if (lineText.trim()) {
    ranges.push({
      start: 0,
      end: lineText.length,
      bold: false,
      italic: false,
    });
  }

  return ranges;
};

/** Bold-only readers keep one range across an italic-only style change. */
export const buildBoldRanges = (
  spans: PdfSpan[],
  lineText: string,
): BoldRange[] => {
  const ranges: BoldRange[] = [];
  for (const { start, end, bold } of buildFontStyleRanges(spans, lineText)) {
    const previous = ranges.at(-1);
    if (previous?.bold === bold) {
      previous.end = end;
    } else {
      ranges.push({ start, end, bold });
    }
  }
  return ranges;
};

// ── Inline builders ──────────────────────────────────────

/** A text segment with optional bold and anonymization. */
export type PdfSegment = {
  text: string;
  bold?: true;
  anonymized?: true;
};

/**
 * Build inline AST nodes from segments.
 *
 * Each segment carries its own bold flag (from per-span
 * detection). Consecutive non-bold text segments merge
 * into one inline to reduce fragment count.
 */
export const segmentsToInlines = (
  segments: readonly PdfSegment[],
): Inline[] => {
  const inlines: Inline[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) {
      continue;
    }
    const prefix = i > 0 ? " " : "";

    if (seg.anonymized) {
      if (prefix && inlines.length > 0) {
        const last = inlines.at(-1);
        if (last?.type === "text" && !last.anonymized) {
          last.text += prefix;
        } else {
          inlines.push({ type: "text", text: prefix });
        }
      }
      inlines.push({
        type: "text",
        text: seg.text,
        anonymized: true,
      });
    } else if (seg.bold) {
      inlines.push({
        type: "bold",
        children: [{ type: "text", text: prefix + seg.text }],
      });
    } else {
      const last = inlines.at(-1);
      if (last?.type === "text" && !last.anonymized) {
        last.text += prefix + seg.text;
      } else {
        inlines.push({
          type: "text",
          text: prefix + seg.text,
        });
      }
    }
  }
  return inlines;
};
