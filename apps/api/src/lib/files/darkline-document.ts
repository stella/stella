// parser-output-unchanged: [sk-courts] The sk-courts adapter disables the optional collection reader and keeps its decision parser unchanged.
import { panic, Result, TaggedError } from "better-result";

import { loadOnce } from "@stll/concurrency/load-once";
import { initSync, PdfDocument, Withheld } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };
import {
  LETTER_ON_PAGE,
  type LetterOnPage,
  lettersOnPage,
  pictureShareOf,
  SCAN_SHARE,
} from "@stll/pdf-engine/letters-shown";
import { readPageLines } from "@stll/pdf-engine/lines";

export const DARKLINE_ENCRYPTED = "encrypted";

/** The page stacks more large letters than one check may read. */
export const PDF_TOO_COMPLEX = "too_complex";

export class PdfEngineError extends TaggedError("PdfEngineError")<{
  message: string;
  operation: string;
  code: string;
}> {}

export const pdfEngineFailure = (operation: string) => (cause: unknown) =>
  new PdfEngineError({
    message: `Darkline failed to ${operation}`,
    operation,
    code: cause === DARKLINE_ENCRYPTED ? cause : "unreadable",
  });

const WITHHELD_REASONS = {
  [Withheld.Clipped]: "clipped",
  [Withheld.PaintedOver]: "covered",
  [Withheld.LayerOff]: "layerOff",
} as const satisfies Record<Withheld, string>;

/** A glyph the page holds. Points on the displayed page, from the top left. */
export type HeldGlyph = {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** `unsure` where the drawing does not settle whether it shows. */
  state:
    | "shown"
    | "unsure"
    | "notDrawn"
    | "noContrast"
    | (typeof WITHHELD_REASONS)[Withheld];
};

type GlyphLine = Pick<HeldGlyph, "text" | "x" | "y" | "width" | "height">;

type DrawnGlyph = Omit<HeldGlyph, "state"> & {
  source: number;
  letters: LetterOnPage[];
  invisible: boolean;
};

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/**
 * One glyph can stand for several characters: it shows if any of its letters
 * does. Signs and spaces only repeat the judgement of what precedes them, so
 * they count where the glyph has nothing else.
 */
const stateOf = ({
  text,
  letters: judged,
  invisible,
}: DrawnGlyph): HeldGlyph["state"] => {
  const characters = Array.from(text);
  const own = judged.filter((_, at) =>
    LETTER_OR_DIGIT.test(characters[at] ?? ""),
  );
  const letters = own.length > 0 ? own : judged;
  if (letters.includes(LETTER_ON_PAGE.SHOWN)) {
    return "shown";
  }
  if (letters.includes(LETTER_ON_PAGE.UNSURE)) {
    return "unsure";
  }
  return invisible ? "notDrawn" : "noContrast";
};

type GlyphGroups<Group> = {
  groups: Map<Group, GlyphLine[]>;
  isPicture: boolean;
};

/**
 * Sorts the page's glyphs into groups and lays each group out as lines in
 * reading order. Glyphs go by their number throughout, so what one group holds
 * cannot turn up in another; null leaves a glyph out of all of them.
 */
const readGlyphGroups = <Group>(
  document: PdfDocument,
  index: number,
  groupOf: (glyph: HeldGlyph) => Group | null,
): Result<GlyphGroups<Group>, PdfEngineError> => {
  using page = document.styledPage(index);
  const read = lettersOnPage({
    pdf: document,
    index,
    page,
    mostWork: Number.POSITIVE_INFINITY,
  });
  if (read.status !== "read") {
    return Result.err(
      new PdfEngineError({
        message: "The page holds more letters than one check may read",
        operation: "read the letters on the page",
        code: PDF_TOO_COMPLEX,
      }),
    );
  }
  const { glyphs, invisible, sources } = page;
  const pageHeight = document.height(index);
  const numbers = new Map<Group, number[]>();
  const sort = (glyph: HeldGlyph, source: number) => {
    const group = groupOf(glyph);
    if (group === null) {
      return;
    }
    const same = numbers.get(group);
    if (same) {
      same.push(source);
    } else {
      numbers.set(group, [source]);
    }
  };

  let open: DrawnGlyph | undefined;
  const close = () => {
    if (open) {
      const { text, x, y, width, height, source } = open;
      sort({ text, x, y, width, height, state: stateOf(open) }, source);
    }
  };
  for (const [at, value] of Array.from(page.text).entries()) {
    const [x = 0, bottom = 0, width = 0, height = 0] = glyphs.subarray(
      at * 6 + 2,
      at * 6 + 6,
    );
    const source = sources[at] ?? panic("A character without its glyph");
    const letter = read.letters[at] ?? panic("A character without a judgement");
    if (open?.source === source) {
      open.text += value;
      open.width += width;
      open.letters.push(letter);
      continue;
    }
    close();
    open = {
      text: value,
      x,
      y: pageHeight - bottom - height,
      width,
      height,
      source,
      letters: [letter],
      invisible: invisible[at] === 1,
    };
  }
  close();
  for (const glyph of page.withheld) {
    const { text, reason, x, y, width, height, source } = glyph;
    sort(
      { text, x, y, width, height, state: WITHHELD_REASONS[reason] },
      source,
    );
    glyph.free();
  }

  const groups = new Map(
    Array.from(numbers, ([group, picked]) => [
      group,
      page.linesOf(new Uint32Array(picked)).map((line) => {
        const { text, x, y, width, height } = line;
        line.free();
        return { text, x, y, width, height };
      }),
    ]),
  );
  const area = document.width(index) * pageHeight;
  return Result.ok({
    groups,
    isPicture: pictureShareOf(page, area) >= SCAN_SHARE,
  });
};

const MAX_MARK_PIXELS = 4_000_000;

/**
 * An empty separator page, unlike a scan, a stamp or letters drawn as shapes. A
 * page that cannot be judged is not called empty.
 */
const isEmptyPage = (document: PdfDocument, index: number): boolean => {
  const pageWidth = document.width(index);
  const pageHeight = document.height(index);
  const area = pageWidth * pageHeight;
  // A picture of one plain color is still a picture.
  using page = document.styledPage(index);
  if (!(area > 0) || pictureShareOf(page, area) >= SCAN_SHARE) {
    return false;
  }
  const scale = Math.min(1, Math.sqrt(MAX_MARK_PIXELS / area));
  const { buffer, byteOffset, byteLength } = document.paint(
    index,
    Math.max(1, Math.round(pageWidth * scale)),
    Math.max(1, Math.round(pageHeight * scale)),
    true,
  );
  const pixels = new Uint32Array(
    buffer,
    byteOffset,
    byteLength / Uint32Array.BYTES_PER_ELEMENT,
  );
  const paper = pixels.at(0);
  return paper !== undefined && pixels.every((pixel) => pixel === paper);
};

// Keep initialization outside the parser result. Missing assets are worker
// failures and must never be treated as a verdict on user bytes.
const initialize = loadOnce(async () => {
  initSync({ module: await Bun.file(enginePath).arrayBuffer() });
});

export const openDarklineDocument = async (bytes: Uint8Array) => {
  await initialize();
  return Result.try({
    try: () => {
      const document = new PdfDocument(bytes);
      return {
        encrypted: document.encrypted,
        text: (index: number) =>
          Result.try({
            try: () => document.text(index),
            catch: pdfEngineFailure("read text"),
          }),
        pageCount: document.pageCount,
        glyphs: (index: number) =>
          Result.try({
            try: () => {
              using page = document.searchPage(index);
              return { text: page.text, boxes: Array.from(page.boxes) };
            },
            catch: pdfEngineFailure("read mark glyphs"),
          }),
        /** The page's glyphs by group, each laid out alone in reading order. */
        glyphGroups: <Group>(
          index: number,
          groupOf: (glyph: HeldGlyph) => Group | null,
        ) =>
          Result.try({
            try: () => readGlyphGroups(document, index, groupOf),
            catch: pdfEngineFailure("compare the page with its text"),
          }).andThen((groups) => groups),
        lines: (index: number) =>
          Result.try({
            try: () => readPageLines(document, index),
            catch: pdfEngineFailure("read lines"),
          }),
        pageSize: (index: number) =>
          Result.try({
            try: () => ({
              pointWidth: document.width(index),
              pointHeight: document.height(index),
            }),
            catch: pdfEngineFailure("load page"),
          }),
        pageHasText: (index: number) =>
          Result.try({
            try: () => document.text(index).trim().length > 0,
            catch: pdfEngineFailure("read text"),
          }),
        /** Nothing is drawn on the page, so recognition would find nothing. */
        isEmptyPage: (index: number) =>
          Result.try({
            try: () => isEmptyPage(document, index),
            catch: pdfEngineFailure("look for marks on the page"),
          }),
        renderPage: ({
          index,
          width,
          height,
        }: {
          index: number;
          width: number;
          height: number;
        }) =>
          Result.try({
            try: () => ({
              width,
              height,
              rgba: document.render(index, width, height),
            }),
            catch: pdfEngineFailure("render page"),
          }),
        close: () => document.free(),
      };
    },
    catch: pdfEngineFailure("load document"),
  });
};
