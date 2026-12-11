/**
 * Where a mark on a matter document's PDF sits on a page, shared by the web
 * viewer that draws it and the API that writes it into a downloaded copy, so
 * the two cannot place the same mark differently.
 *
 * A mark's anchor is a page and UTF-16 offsets into that page's text as LibPDF
 * extracts it, the quoted words, and the digest of the page text it was
 * placed on. Both sides read the same bytes with the same extractor and keep
 * the glyph box behind every unit, so placing a mark is a slice of those
 * boxes, in PDF user space.
 */

import { panic } from "better-result";

import { normalizeUnicode } from "@stll/text-normalize";

import type {
  ReaderAnnotationColor,
  ReaderAnnotationStyle,
} from "./legal-reader-annotations";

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

/** A glyph's box in PDF user space: origin bottom left, in points. */
export type PdfTextBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** One character as LibPDF extracts it: its box, baseline and size, in user
 *  space. */
type ExtractedPdfChar = {
  char: string;
  bbox: PdfTextBox;
  baseline: number;
  fontSize: number;
};

/**
 * The shape of LibPDF's `PDFPage.extractText()` this module reads. Written
 * out structurally so the contract does not depend on the PDF library.
 */
export type ExtractedPdfPageText = {
  lines: readonly {
    spans: readonly {
      chars: readonly ExtractedPdfChar[];
    }[];
  }[];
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

/**
 * `baseline` is a y coordinate, so the band only applies to upright text: a
 * box that rises at least this far above its baseline. Text turned 180° or
 * clockwise sits at or below it and keeps its stated box.
 */
const UPRIGHT_MIN_RISE_EM = 0.3;

/** A glyph's box grown to the nominal band when upright; it never shrinks
 *  (redaction covers what the descriptor's box covered). */
const toGlyphBox = ({ bbox, baseline, fontSize }: ExtractedPdfChar) => {
  if (bbox.y + bbox.height - baseline < UPRIGHT_MIN_RISE_EM * fontSize) {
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
 * A page's text as LibPDF extracts it, with the glyph box behind each UTF-16
 * unit (null for the newline between lines). The text is LibPDF's own page
 * text: lines of span characters joined by "\n".
 */
export type PdfPageGlyphText = {
  boxesByOffset: (PdfTextBox | null)[];
  text: string;
};

export const readPdfPageGlyphText = (
  pageText: ExtractedPdfPageText,
): PdfPageGlyphText => {
  const boxesByOffset: (PdfTextBox | null)[] = [];
  const textParts: string[] = [];

  for (const [lineIndex, line] of pageText.lines.entries()) {
    if (lineIndex > 0) {
      textParts.push("\n");
      boxesByOffset.push(null);
    }

    for (const span of line.spans) {
      for (const character of span.chars) {
        textParts.push(character.char);
        const box = toGlyphBox(character);
        for (const _codeUnit of character.char.split("")) {
          boxesByOffset.push(box);
        }
      }
    }
  }

  return { boxesByOffset, text: textParts.join("") };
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
};

export type MarkPageText = PdfPageGlyphText & { sha256: string };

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
  | { type: "placed"; boxes: PdfTextBox[]; range: TextRange }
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
  near,
  pageText,
  words,
}: {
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

const placed = (
  page: PdfPageGlyphText,
  range: TextRange | null,
  reason: DetachedReason,
): MarkPlacement => {
  const boxes = range === null ? [] : boxesFor(page, range);
  return range === null || boxes.length === 0
    ? { type: "detached", reason }
    : { type: "placed", boxes, range };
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
 * version's) takes the stored offsets as they are. This file's page read
 * differently (a newer extractor) still shows the quoted words where they
 * are found nearest their old place. Another version's page that reads
 * differently is not this mark's text: the mark is detached, never drawn
 * over other words.
 */
export const placeMark = ({
  anchor,
  page,
  pagesRead,
  viewedFieldId,
}: PlaceMarkOptions): MarkPlacement => {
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
  if (
    page.sha256 === anchor.pageTextSha256 &&
    page.text.slice(anchor.startOffset, anchor.endOffset) === anchor.quote
  ) {
    return placed(
      page,
      { start: anchor.startOffset, end: anchor.endOffset },
      DETACHED_REASON.textChanged,
    );
  }
  if (anchor.fieldId !== viewedFieldId) {
    return { type: "detached", reason: DETACHED_REASON.otherVersion };
  }
  return placed(
    page,
    findWordsOnPage({
      near: anchor.startOffset,
      pageText: page.text,
      words: anchor.quote,
    }),
    DETACHED_REASON.textChanged,
  );
};
