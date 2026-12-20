/**
 * Where a mark on a matter document's PDF sits on a page, shared by the web
 * viewer that draws it and the API that writes it into a downloaded copy, so
 * the two cannot place the same mark differently.
 *
 * A mark's anchor is a page and UTF-16 offsets into that page's text in its
 * recorded extraction version, the quoted words, and the
 * digest of the page text it was placed on. Both sides read the same bytes
 * with the same extractor and keep the glyph box behind every unit, so
 * placing a mark is a slice of those boxes, in PDF user space.
 */

import { panic } from "better-result";

import { normalizeUnicode } from "@stll/text-normalize";

import type {
  ReaderAnnotationColor,
  ReaderAnnotationStyle,
} from "./legal-reader-annotations";
import {
  DARKLINE_OFFSET_VERSION,
  isUprightGlyph,
  PDF_OFFSET_VERSION,
  PDF_PAGE_LINE_ORDER,
  pdfPageLinesText,
  readPdfPageLines,
} from "./pdf-page-lines";
import type {
  ExtractedPdfChar,
  ExtractedPdfPageText,
  PdfOffsetVersion,
  PdfPageLine,
  PdfTextBox,
} from "./pdf-page-lines";

/**
 * How a comment's passage is marked, in the viewer and in a downloaded copy:
 * a sky wash over the words (the viewer draws it lighter than a reader's own
 * highlight), so the passage stays legible and reads as annotated.
 */
export const PDF_COMMENT_MARK = {
  style: "highlight",
  color: "sky",
} as const satisfies {
  style: ReaderAnnotationStyle;
  color: ReaderAnnotationColor;
};

/**
 * The band, in ems of the font size, that a line of type fills below and
 * above its baseline. LibPDF sizes a glyph box from the font descriptor's
 * ascent and descent, which many PDFs misstate (a zero or positive descent,
 * a Type 3 font's metrics read in the wrong units): the box's bottom then
 * sits on or above the baseline, so an underline drawn along it crosses the
 * words. The baseline and size are exact, so every glyph box spans at least
 * this band.
 */
const NOMINAL_DESCENT_EM = 0.2;
const NOMINAL_ASCENT_EM = 0.8;

/** A glyph's box grown to the nominal band when upright; it never shrinks
 *  (redaction covers what the descriptor's box covered). */
const toGlyphBox = (glyph: ExtractedPdfChar) => {
  const { bbox, baseline, fontSize } = glyph;
  // `baseline` is a y coordinate, so the band only applies to upright text;
  // text turned 180° or clockwise keeps its stated box.
  if (!isUprightGlyph(glyph)) {
    return bbox;
  }
  const bottom = Math.min(bbox.y, baseline - NOMINAL_DESCENT_EM * fontSize);
  const top = Math.max(
    bbox.y + bbox.height,
    baseline + NOMINAL_ASCENT_EM * fontSize,
  );
  return { x: bbox.x, y: bottom, width: bbox.width, height: top - bottom };
};

/**
 * A page's text in reading order (`readPdfPageLines`), with the glyph box
 * behind each UTF-16 unit (null for the newline between lines).
 */
export type PdfPageGlyphText = {
  boxesByOffset: (PdfTextBox | null)[];
  text: string;
};

export const unpackPageGlyphs = ({
  text,
  boxes,
}: {
  text: string;
  boxes: Float32Array | readonly number[];
}): PdfPageGlyphText => {
  const boxesByOffset: PdfPageGlyphText["boxesByOffset"] = [];
  for (let i = 0; i < boxes.length; i += 4) {
    const x = boxes[i];
    const y = boxes[i + 1];
    const width = boxes[i + 2];
    const height = boxes[i + 3];
    boxesByOffset.push(
      x !== undefined &&
        y !== undefined &&
        width !== undefined &&
        height !== undefined &&
        width > 0 &&
        height > 0
        ? { x, y, width, height }
        : null,
    );
  }
  return { text, boxesByOffset };
};

const glyphTextOf = (lines: readonly PdfPageLine[]): PdfPageGlyphText => {
  const boxesByOffset: (PdfTextBox | null)[] = [];
  for (const [lineIndex, line] of lines.entries()) {
    if (lineIndex > 0) {
      boxesByOffset.push(null);
    }
    for (const character of line) {
      const box = toGlyphBox(character);
      for (const _codeUnit of character.char.split("")) {
        boxesByOffset.push(box);
      }
    }
  }
  return { boxesByOffset, text: pdfPageLinesText(lines) };
};

export const readPdfPageGlyphText = (
  pageText: ExtractedPdfPageText,
): PdfPageGlyphText => glyphTextOf(readPdfPageLines(pageText).lines);

/**
 * A page's glyph text for resolving stored anchors: in reading order, and in
 * LibPDF's own line order where the page has columns and the two differ.
 * Anchors stored before pages were read in reading order (a mark's offsets
 * and digest, a verification's page text) index the line order. That copy
 * can go once no stored anchor on a page with columns still names it.
 */
export type PdfPageAnchorText = PdfPageGlyphText & {
  lineOrder: PdfLineOrderGlyphText | null;
};

/**
 * A page's glyph text in LibPDF's line order, with, for each UTF-16 unit,
 * the offset of the same glyph's unit in the reading order: null for the
 * newline between lines, and for a space between two columns, which the
 * reading order leaves out.
 */
export type PdfLineOrderGlyphText = PdfPageGlyphText & {
  readingOffsetByOffset: (number | null)[];
};

/** The same glyphs (the same objects) in both orders, matched by identity. */
const readingOffsetsOf = (
  reading: readonly PdfPageLine[],
  lineOrder: readonly PdfPageLine[],
): (number | null)[] => {
  const readingOffsetOf = new Map<ExtractedPdfChar, number>();
  let offset = 0;
  for (const [lineIndex, line] of reading.entries()) {
    offset += lineIndex > 0 ? 1 : 0;
    for (const glyph of line) {
      readingOffsetOf.set(glyph, offset);
      offset += glyph.char.length;
    }
  }
  const byOffset: (number | null)[] = [];
  for (const [lineIndex, line] of lineOrder.entries()) {
    if (lineIndex > 0) {
      byOffset.push(null);
    }
    for (const glyph of line) {
      const at = readingOffsetOf.get(glyph);
      for (let unit = 0; unit < glyph.char.length; unit += 1) {
        byOffset.push(at === undefined ? null : at + unit);
      }
    }
  }
  return byOffset;
};

export const readPdfPageAnchorText = (
  pageText: ExtractedPdfPageText,
): PdfPageAnchorText => {
  const { order, lines } = readPdfPageLines(pageText);
  if (order === PDF_PAGE_LINE_ORDER.extracted) {
    return { ...glyphTextOf(lines), lineOrder: null };
  }
  const lineOrder = pageText.lines.map((line) =>
    line.spans.flatMap((span) => span.chars),
  );
  return {
    ...glyphTextOf(lines),
    lineOrder: {
      ...glyphTextOf(lineOrder),
      readingOffsetByOffset: readingOffsetsOf(lines, lineOrder),
    },
  };
};

const MIN_SAME_LINE_OVERLAP_RATIO = 0.5;
const MAX_INLINE_GAP_HEIGHT_RATIO = 0.75;

const verticalOverlap = (first: PdfTextBox, second: PdfTextBox) =>
  Math.max(
    0,
    Math.min(first.y + first.height, second.y + second.height) -
      Math.max(first.y, second.y),
  );

const canMergeBoxes = (current: PdfTextBox, next: PdfTextBox): boolean => {
  const minimumHeight = Math.min(current.height, next.height);
  const horizontalGap = Math.max(
    0,
    next.x - (current.x + current.width),
    current.x - (next.x + next.width),
  );
  const maximumInlineGap =
    Math.max(current.height, next.height) * MAX_INLINE_GAP_HEIGHT_RATIO;

  return (
    minimumHeight > 0 &&
    verticalOverlap(current, next) / minimumHeight >=
      MIN_SAME_LINE_OVERLAP_RATIO &&
    horizontalGap <= maximumInlineGap
  );
};

/** Glyph boxes in reading order, merged into one box per run on a line. */
export const mergePdfTextBoxes = (
  boxes: readonly PdfTextBox[],
): PdfTextBox[] => {
  const merged: PdfTextBox[] = [];

  for (const box of boxes) {
    if (box.width <= 0 || box.height <= 0) {
      continue;
    }

    const current = merged.at(-1);
    if (!current || !canMergeBoxes(current, box)) {
      merged.push({ ...box });
      continue;
    }

    const right = Math.max(current.x + current.width, box.x + box.width);
    const top = Math.max(current.y + current.height, box.y + box.height);
    current.x = Math.min(current.x, box.x);
    current.y = Math.min(current.y, box.y);
    current.width = right - current.x;
    current.height = top - current.y;
  }

  return merged;
};

export type TextRange = { start: number; end: number };

export type MarkAnchor = {
  /** The file the mark was placed on. */
  fieldId: string;
  pageNumber: number;
  startOffset: number;
  endOffset: number;
  quote: string;
  pageTextSha256: string;
  pdfOffsetVersion?: string | null;
};

/** A page's glyph text with its digest, in reading order and, where the page
 *  has columns, in the line order marks made before it was read in reading
 *  order name (`PdfPageAnchorText`). */
type DigestedGlyphText = PdfPageGlyphText & { sha256: string };
export type MarkPageText = DigestedGlyphText & {
  pdfOffsetVersion?: PdfOffsetVersion;
  lineOrder: (PdfLineOrderGlyphText & { sha256: string }) | null;
};

/** Why a mark is listed beside the pages instead of drawn on one. */
export const DETACHED_REASON = {
  /** Placed on another version, whose page read differently. */
  otherVersion: "other-version",
  /** This file's page no longer reads as it did; the words are not on it. */
  textChanged: "text-changed",
} as const;
export type DetachedReason =
  (typeof DETACHED_REASON)[keyof typeof DETACHED_REASON];

export type MarkPlacement =
  /** The page's text is still being read. */
  | { type: "reading" }
  /** `range` indexes the page text the mark was placed by: the reading
   *  order, or the line order of a mark made before it. `readingOffset` is
   *  where its first glyph stands in the reading order, whichever text
   *  placed it, so marks on a page sort by where they are read. */
  | {
      type: "placed";
      boxes: PdfTextBox[];
      range: TextRange;
      readingOffset: number;
    }
  | { type: "detached"; reason: DetachedReason };

const isWhitespace = (character: string) => /\s/u.test(character);

/** ASCII is its own NFKC form; these are its `\s` units. */
const ASCII_LIMIT = 0x80;
const isAsciiWhitespace = (code: number) =>
  code === 0x20 || (code >= 0x09 && code <= 0x0d);

/**
 * The page text without whitespace and with every character in its
 * compatibility form, and where each unit came from. PDF.js gives a
 * selection's ligatures as their letters ("fi") while LibPDF keeps the
 * glyph's own character ("\uFB01"), so both sides are compared as NFKC.
 * Each character is normalized on its own so every unit of an expansion
 * still points back at the one character it came from; ASCII, most of any
 * page, is taken as it is.
 */
const squeeze = (text: string) => {
  const units: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  /** A page repeats few characters beyond ASCII; each is folded once. */
  const foldedByPoint = new Map<number, string[]>();
  let index = 0;
  while (index < text.length) {
    const point =
      text.codePointAt(index) ?? panic("A unit inside the text has no point");
    if (point < ASCII_LIMIT) {
      if (!isAsciiWhitespace(point)) {
        units.push(text.charAt(index));
        starts.push(index);
        ends.push(index + 1);
      }
      index += 1;
      continue;
    }
    const character = String.fromCodePoint(point);
    const next = index + character.length;
    let folded = foldedByPoint.get(point);
    if (folded === undefined) {
      folded = isWhitespace(character)
        ? []
        : normalizeUnicode(character, "NFKC")
            .split("")
            .filter((unit) => !isWhitespace(unit));
      foldedByPoint.set(point, folded);
    }
    for (const unit of folded) {
      units.push(unit);
      starts.push(index);
      ends.push(next);
    }
    index = next;
  }
  return { text: units.join(""), starts, ends };
};

/**
 * Where the words occur in the page text with whitespace ignored, the
 * occurrence starting nearest `near` first; ranges into the page text, from
 * the first word's first unit to the last word's last. An occurrence that
 * starts or ends inside a character's expansion ("ff" in "\uFB03") covers
 * that whole character, and loses to one that starts and ends on whole
 * characters wherever it is.
 */
export const findWordsOnPage = ({
  unique = false,
  near,
  pageText,
  words,
}: {
  unique?: boolean;
  near: number;
  pageText: string;
  words: string;
}): TextRange | null => {
  const needle = squeeze(words).text;
  if (needle.length === 0) {
    return null;
  }
  const page = squeeze(pageText);
  let best: (TextRange & { whole: boolean }) | null = null;
  for (
    let found = page.text.indexOf(needle);
    found !== -1;
    found = page.text.indexOf(needle, found + 1)
  ) {
    const last = found + needle.length - 1;
    const start =
      page.starts.at(found) ?? panic("A squeezed unit lost its offset");
    const end = page.ends.at(last) ?? panic("A squeezed unit lost its offset");
    const whole =
      (found === 0 || page.starts.at(found - 1) !== start) &&
      page.starts.at(last + 1) !== page.starts.at(last);
    if (unique && (best !== null || !whole)) {
      return null;
    }
    if (
      best === null ||
      (whole && !best.whole) ||
      (whole === best.whole &&
        Math.abs(start - near) < Math.abs(best.start - near))
    ) {
      best = { start, end, whole };
    }
  }
  return best === null ? null : { start: best.start, end: best.end };
};

const boxesFor = (page: PdfPageGlyphText, range: TextRange): PdfTextBox[] =>
  mergePdfTextBoxes(
    page.boxesByOffset
      .slice(range.start, range.end)
      .filter((box): box is PdfTextBox => box !== null),
  );

/** One of a page's texts a mark may be placed by, with where an offset
 *  into it reads in the page's reading order. */
type PlacingText = {
  glyphs: DigestedGlyphText;
  readingOffsetOf: (offset: number) => number;
};

/** The texts a mark may be placed by: the reading order, then the line
 *  order. An offset into the line order reads where its glyph, or the first
 *  glyph after it that the reading order keeps, reads. */
const placingTexts = (page: MarkPageText): PlacingText[] => {
  const reading = { glyphs: page, readingOffsetOf: (offset: number) => offset };
  const { lineOrder } = page;
  if (lineOrder === null) {
    return [reading];
  }
  return [
    reading,
    {
      glyphs: lineOrder,
      readingOffsetOf: (offset) => {
        const { readingOffsetByOffset } = lineOrder;
        for (let at = offset; at < readingOffsetByOffset.length; at += 1) {
          const readingOffset = readingOffsetByOffset.at(at);
          if (readingOffset !== undefined && readingOffset !== null) {
            return readingOffset;
          }
        }
        return page.text.length;
      },
    },
  ];
};

const placed = (
  { glyphs, readingOffsetOf }: PlacingText,
  range: TextRange | null,
  reason: DetachedReason,
): MarkPlacement => {
  const boxes = range === null ? [] : boxesFor(glyphs, range);
  return range === null || boxes.length === 0
    ? { type: "detached", reason }
    : {
        type: "placed",
        boxes,
        range,
        readingOffset: readingOffsetOf(range.start),
      };
};

type PlaceMarkOptions = {
  anchor: MarkAnchor;
  /** The text of the anchor's page in the file shown; undefined while it is
   *  read or when the file has no such page. */
  page: MarkPageText | undefined;
  /** The page texts are read, so a missing page is truly missing. */
  pagesRead: boolean;
  /** The file being shown or downloaded. */
  viewedFieldId: string;
};

/**
 * Where a mark sits on the file shown. A page that reads exactly as it did
 * when the mark was made (the same digest, on this file or another
 * version's) takes the stored offsets as they are, into the reading order or
 * into the line order a mark made before reading order names. This file's
 * page read differently (a newer extractor) still shows the quoted words
 * where they are found nearest their old place, in either order. Another
 * version's page that reads differently is not this mark's text: the mark is
 * detached, never drawn over other words.
 */
export const placeMark = ({
  anchor,
  page,
  pagesRead,
  viewedFieldId,
}: PlaceMarkOptions): MarkPlacement => {
  const version = anchor.pdfOffsetVersion ?? null;
  if (
    version !== null &&
    version !== PDF_OFFSET_VERSION &&
    version !== DARKLINE_OFFSET_VERSION
  ) {
    return { type: "detached", reason: DETACHED_REASON.textChanged };
  }
  if (page === undefined) {
    return pagesRead
      ? {
          type: "detached",
          reason:
            anchor.fieldId === viewedFieldId
              ? DETACHED_REASON.textChanged
              : DETACHED_REASON.otherVersion,
        }
      : { type: "reading" };
  }
  const pageVersion = page.pdfOffsetVersion ?? PDF_OFFSET_VERSION;
  const migrating =
    pageVersion === DARKLINE_OFFSET_VERSION &&
    version !== DARKLINE_OFFSET_VERSION;
  if (!migrating && (version ?? PDF_OFFSET_VERSION) !== pageVersion) {
    return { type: "detached", reason: DETACHED_REASON.textChanged };
  }
  const orders = placingTexts(
    version === null ? page : { ...page, lineOrder: null },
  );
  const sameText = orders.find(
    ({ glyphs }) =>
      glyphs.sha256 === anchor.pageTextSha256 &&
      glyphs.text.slice(anchor.startOffset, anchor.endOffset) === anchor.quote,
  );
  if (sameText !== undefined) {
    return placed(
      sameText,
      { start: anchor.startOffset, end: anchor.endOffset },
      DETACHED_REASON.textChanged,
    );
  }
  if (anchor.fieldId !== viewedFieldId) {
    return { type: "detached", reason: DETACHED_REASON.otherVersion };
  }
  // The stored offset indexes the order the mark was made on, which a
  // page that reads differently no longer tells: each order takes it as its
  // own offset, and the words found nearer it win (the reading order on a
  // tie).
  let nearest: { order: PlacingText; range: TextRange } | null = null;
  for (const order of orders) {
    const range = findWordsOnPage({
      // Across extractors a changed digest invalidates proximity.
      unique: migrating,
      near: anchor.startOffset,
      pageText: order.glyphs.text,
      words: anchor.quote,
    });
    if (
      range !== null &&
      (nearest === null ||
        Math.abs(range.start - anchor.startOffset) <
          Math.abs(nearest.range.start - anchor.startOffset))
    ) {
      nearest = { order, range };
    }
  }
  return nearest === null
    ? { type: "detached", reason: DETACHED_REASON.textChanged }
    : placed(nearest.order, nearest.range, DETACHED_REASON.textChanged);
};

type MarkOnPage = {
  pageNumber: number;
  startOffset: number;
  placement: MarkPlacement;
};

const readingPosition = ({ placement }: MarkOnPage) =>
  placement.type === "placed"
    ? placement.readingOffset
    : Number.MAX_SAFE_INTEGER;

/**
 * Marks in reading order: by page, then by where each is read on it (a
 * mark made on the line order of a page in columns sorts among those made
 * on its reading order); marks not placed follow their page's placed marks,
 * by their stored offsets.
 */
export const compareMarksInReadingOrder = (
  first: MarkOnPage,
  second: MarkOnPage,
): number =>
  first.pageNumber - second.pageNumber ||
  readingPosition(first) - readingPosition(second) ||
  first.startOffset - second.startOffset;
