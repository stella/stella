/**
 * What a PDF page shows, against what its text says.
 *
 * A page can carry text that a text reader returns and a person never sees.
 * The engine compares the page drawn with and without its text and says which
 * characters show; this module groups the others for a person to read, and
 * builds what a text reader or a model may be given instead.
 *
 * A text layer under a scan counts as shown where the scan shows print.
 * Whether that layer says what the scan says is a separate question that needs
 * recognition; this check does not answer it. A character the drawing does not
 * settle counts as shown too.
 */
import { type InferOk, Result } from "better-result";

import type { HeldGlyph } from "@/api/lib/files/darkline-document";
import {
  openDarklineDocument,
  PDF_TOO_COMPLEX,
  PdfEngineError,
} from "@/api/lib/files/darkline-document";
import { openRenderedPages } from "@/api/lib/files/darkline-page-editor";

/** Pixels per point: enough for the thin strokes of 5 pt type to register. */
const RENDER_SCALE = 2;
const MAX_RENDER_PIXELS = 16_000_000;
/** Displayed size in points under which nobody reads a character. */
const MIN_READABLE_SIZE = 2;
/** Fewer hidden letters than this on a page are noise, such as a lone mark. */
const MIN_HIDDEN_LETTERS = 2;

export type HiddenTextReason =
  Exclude<HeldGlyph["state"], "shown" | "unsure"> | "outsidePage" | "tooSmall";

type DisplayBox = { x: number; y: number; width: number; height: number };

type HiddenText = {
  /** 1-based, as the viewer numbers pages. */
  pageNumber: number;
  text: string;
  reason: HiddenTextReason;
  /**
   * On the displayed page, in points from its top left. Named unlike a box in
   * PDF units, which counts from the bottom, so neither passes for the other.
   */
  box: { left: number; top: number; width: number; height: number };
};

type OpenDocument = InferOk<Awaited<ReturnType<typeof openDarklineDocument>>>;
type Raster = { width: number; height: number; rgba: Uint8Array };

type PageReading = {
  hidden: HiddenText[];
  visible: { text: string; box: DisplayBox }[];
  /** Pictures fill the page, as in a scan. */
  isPicture: boolean;
  pointWidth: number;
  pointHeight: number;
};

type PageSize = { pointWidth: number; pointHeight: number };

const reasonOf = (
  { state, x, y, width, height }: HeldGlyph,
  { pointWidth, pointHeight }: PageSize,
): HiddenTextReason | null => {
  if (
    x + width <= 0 ||
    y + height <= 0 ||
    x >= pointWidth ||
    y >= pointHeight
  ) {
    return "outsidePage";
  }
  // Text can run in either direction, so its size is the longer side.
  if (Math.max(width, height) < MIN_READABLE_SIZE) {
    return "tooSmall";
  }
  return state === "shown" || state === "unsure" ? null : state;
};

const LETTER = /[\p{L}\p{N}]/u;
/** Spaces, and marks that never print, such as joiners and direction marks. */
const BLANK = /^[\s\p{Cf}\p{Cc}]*$/u;

const SHOWN = "shown";

const renderDisplayed = (
  document: OpenDocument,
  index: number,
): Result<
  { raster: Raster; pointWidth: number; pointHeight: number },
  PdfEngineError
> =>
  Result.gen(function* () {
    const { pointWidth, pointHeight } = yield* document.pageSize(index);
    const wanted = Math.min(
      RENDER_SCALE,
      Math.sqrt(MAX_RENDER_PIXELS / (pointWidth * pointHeight)),
    );
    const width = Math.max(1, Math.round(pointWidth * wanted));
    const height = Math.max(1, Math.round(pointHeight * wanted));
    const raster = yield* document.renderPage({
      index,
      width: Math.min(width, Math.floor(MAX_RENDER_PIXELS / height)),
      height: Math.min(height, MAX_RENDER_PIXELS),
    });
    return Result.ok({ raster, pointWidth, pointHeight });
  });

/**
 * Nothing is drawn on the page, so recognition would find nothing either: an
 * empty separator page, unlike a scan or letters drawn as shapes.
 */
export const isEmptyPage = (
  document: OpenDocument,
  index: number,
): Result<boolean, PdfEngineError> =>
  Result.gen(function* () {
    // A picture of one plain color is still a picture.
    const { isPicture } = yield* document.glyphGroups(index, () => null);
    if (isPicture) {
      return Result.ok(false);
    }
    const { raster } = yield* renderDisplayed(document, index);
    const { buffer, byteOffset, byteLength } = raster.rgba;
    const pixels = new Uint32Array(
      buffer,
      byteOffset,
      byteLength / Uint32Array.BYTES_PER_ELEMENT,
    );
    const paper = pixels.at(0);
    return Result.ok(pixels.every((pixel) => pixel === paper));
  });

const readPage = (
  document: OpenDocument,
  index: number,
): Result<PageReading, PdfEngineError> =>
  Result.gen(function* () {
    const size = yield* document.pageSize(index);
    const { groups, isPicture } = yield* document.glyphGroups(
      index,
      (glyph) => {
        // A space has nothing to show; the layout puts one where a gap is.
        if (BLANK.test(glyph.text)) {
          return glyph.state === "shown" || glyph.state === "unsure"
            ? SHOWN
            : null;
        }
        return reasonOf(glyph, size) ?? SHOWN;
      },
    );

    const visible: PageReading["visible"] = [];
    const hidden: HiddenText[] = [];
    for (const [group, lines] of groups) {
      for (const { text: raw, ...box } of lines) {
        const text = raw.replaceAll(/ {2,}/gu, " ").trim();
        if (group === SHOWN) {
          if (text !== "") {
            visible.push({ text, box });
          }
        } else if (LETTER.test(text)) {
          const { x: left, y: top, width, height } = box;
          hidden.push({
            pageNumber: index + 1,
            text,
            reason: group,
            box: { left, top, width, height },
          });
        }
      }
    }
    const letters = hidden.reduce(
      (total, { text }) =>
        total + Array.from(text).filter((value) => LETTER.test(value)).length,
      0,
    );
    if (letters < MIN_HIDDEN_LETTERS) {
      hidden.length = 0;
    }
    return Result.ok({ hidden, visible, isPicture, ...size });
  });

/** What a PDF shows. `pages` holds only the pages that hide text, by index. */
export type VisiblePdfScan = {
  hidden: HiddenText[];
  pageCount: number;
  pages: ReadonlyMap<number, PageReading>;
  /** Each page's text in page order, without what it hides. */
  texts: string[];
  /** 1-based pages that are a picture without text: only recognition reads them. */
  scannedPages: number[];
};

type ScanOptions = {
  /** A longer document is refused, for callers that share a time limit. */
  maxPages?: number;
};

/** Decodes untrusted bytes: call it inside a worker only. */
export const scanVisiblePdf = async (
  source: Uint8Array,
  { maxPages = Number.POSITIVE_INFINITY }: ScanOptions = {},
): Promise<Result<VisiblePdfScan, PdfEngineError>> => {
  const opened = await openDarklineDocument(source);
  if (Result.isError(opened)) {
    return Result.err(opened.error);
  }
  const document = opened.value;
  const pages = new Map<number, PageReading>();
  const texts: string[] = [];
  const scannedPages: number[] = [];
  try {
    if (document.pageCount > maxPages) {
      return Result.err(
        new PdfEngineError({
          message: "The document has more pages than this check may read",
          operation: "compare the pages with their text",
          code: PDF_TOO_COMPLEX,
        }),
      );
    }
    for (let index = 0; index < document.pageCount; index++) {
      const page = readPage(document, index);
      if (Result.isError(page)) {
        return Result.err(page.error);
      }
      const { hidden, visible, isPicture } = page.value;
      if (hidden.length > 0) {
        pages.set(index, page.value);
        texts.push(visible.map(({ text }) => text).join("\n"));
      } else {
        const text = document.text(index);
        if (Result.isError(text)) {
          return Result.err(text.error);
        }
        texts.push(text.value.trim());
      }
      if (visible.length === 0 && isPicture) {
        scannedPages.push(index + 1);
      }
    }
    return Result.ok({
      hidden: Array.from(pages.values()).flatMap(({ hidden }) => hidden),
      pageCount: document.pageCount,
      pages,
      texts,
      scannedPages,
    });
  } finally {
    document.close();
  }
};

/**
 * Boxes for the text layer, as fractions of the displayed page. Text keeps its
 * place, except on a page with sideways runs: the layer only writes upright,
 * and a line squeezed into a sideways box loses its doubled letters. Such a
 * page lists its text from top to bottom instead; its image shows the places.
 */
const layerBoxes = ({
  visible,
  pointWidth,
  pointHeight,
}: PageReading): Float64Array => {
  const sideways = visible.some(
    ({ text, box }) => text.length > 3 && box.height > box.width * 1.5,
  );
  return new Float64Array(
    visible.flatMap(({ box }, row) =>
      sideways
        ? [0, row / visible.length, 1, (row + 0.8) / visible.length]
        : [
            box.x / pointWidth,
            box.y / pointHeight,
            (box.x + box.width) / pointWidth,
            (box.y + box.height) / pointHeight,
          ],
    ),
  );
};

/**
 * The PDF as a model may read it: the source itself when it hides nothing,
 * otherwise a copy whose affected pages are their own rendering plus the text
 * that shows on it. Never store or deliver the copy as the document.
 */
export const visiblePdfCopy = async (
  source: Uint8Array,
  scan: VisiblePdfScan,
): Promise<Result<Uint8Array, PdfEngineError>> => {
  if (scan.pages.size === 0) {
    return Result.ok(source);
  }
  const opened = await openDarklineDocument(source);
  if (Result.isError(opened)) {
    return Result.err(opened.error);
  }
  const document = opened.value;
  try {
    using rendered = await openRenderedPages();
    for (const [index, reading] of scan.pages) {
      const page = renderDisplayed(document, index);
      if (Result.isError(page)) {
        return Result.err(page.error);
      }
      rendered.add({
        index,
        ...page.value,
        lines: reading.visible.map(({ text }) => text),
        boxes: layerBoxes(reading),
      });
    }
    return rendered.replaceIn(source);
  } finally {
    document.close();
  }
};
