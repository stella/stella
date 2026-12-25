/**
 * The letters a page shows.
 *
 * A PDF's text and its drawing are two things: a page can hold text it does
 * not show. The text of a page follows what the page shows, so each letter is
 * read from the drawing: the page is drawn once with its text and once without
 * it, and a letter is shown where the two differ.
 */
import { maxOf, minOf } from "@stll/collections";

import {
  type PdfDocument,
  type StyledPage,
  Withheld,
} from "./generated/darkline.js";

/**
 * - `shown`: part of the page's text.
 * - `absent`: the page draws nothing of it.
 * - `unsure`: the drawing does not settle it; a person has to look.
 */
export const LETTER_ON_PAGE = {
  ABSENT: "absent",
  SHOWN: "shown",
  UNSURE: "unsure",
} as const;
export type LetterOnPage = (typeof LETTER_ON_PAGE)[keyof typeof LETTER_ON_PAGE];

export type LettersOnPage = {
  status: "read";
  /** By character of `StyledPage.text`. */
  letters: LetterOnPage[];
  /** Letters and digits the page's text goes without. */
  absent: number;
  /** Letters and digits that keep the file from being read. */
  unsure: number;
  /** The work the page took: pixels drawn, and pixels its letters hold. */
  work: number;
};

/** Pixels per point: a 5-point letter still stands on five rows. */
const SCALE = 2;
/** The second look at a letter whose strokes are thinner than a pixel. */
const CLOSE_SCALE = 6;
/** The engine draws at most this many pixels at once. */
const MAX_PIXELS = 16_777_216;
/** Two pixels of one colour differ by less than this, of 255. */
const SAME_COLOUR = 12;
/** A plain ground varies less than this between its lightest and darkest pixel. */
const PLAIN_GROUND = 40;
/** A plain ground darker than this is no paper. */
const DARK_GROUND = 90;
/** The share of a letter that has to be drawn for the letter to be shown. */
const SHOWN_SHARE = 0.5;
/**
 * A letter is drawn with 0.8 to 1.25 times the ink its outline has. Much less
 * and something lies over part of it; much more and something else is drawn
 * with the text at its place.
 */
const LEAST_INK = 0.5;
const MOST_INK = 2;
/** Letters of one word share less of their boxes than this. */
const SET_CLOSE = 0.15;
/** Pictures that fill this share of a page are the page: a scan with its text layer. */
export const SCAN_SHARE = 0.5;
/** About three printed lines: more text than this does not go missing without a person looking. */
const FEW_LINES = 240;

/** What judging a letter costs at least, in pixels, however small it is. */
const LEAST_COST = 64;
/**
 * The most pixels a page's letters may hold together: four pages drawn in full.
 * A printed page holds less than one; a page can stack any number of letters on
 * one place, and over this it is not drawn at all.
 */
const LETTERS_BUDGET = 4 * MAX_PIXELS;

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** Raised, lowered and spacing marks: `¹`, `ª`, `ˇ`, Arabic vowel signs alone. */
const MARK_ALONE = /[\p{Lm}\p{No}ªº\u{FE70}-\u{FE7F}]/u;

/**
 * A letter that stands on the baseline and reaches the middle of its box, also
 * in a compatibility form (`Ａ`, `ﬁ`, `Ⅳ`). A mark alone does not, and is
 * looked for in the whole box, where a line close by can reach.
 */
const isUpright = (char: string) =>
  LETTER_OR_DIGIT.test(char) && !MARK_ALONE.test(char);

type Drawing = { pixels: Uint8Array; width: number; height: number };
type Zone = { left: number; right: number; top: number; bottom: number };

/** Perceived lightness of one pixel, 0 to 255. */
const lightness = ({ pixels, width }: Drawing, x: number, y: number) => {
  const at = (y * width + x) * 4;
  return (
    0.299 * (pixels[at] ?? 0) +
    0.587 * (pixels[at + 1] ?? 0) +
    0.114 * (pixels[at + 2] ?? 0)
  );
};

const differs = (left: Drawing, right: Drawing, x: number, y: number) => {
  const at = (y * left.width + x) * 4;
  for (let channel = at; channel < at + 3; channel += 1) {
    if (
      Math.abs((left.pixels[channel] ?? 0) - (right.pixels[channel] ?? 0)) >
      SAME_COLOUR
    ) {
      return true;
    }
  }
  return false;
};

type Point = { x: number; y: number };

/** Twice the area inside the corners, by sign of their turn. */
const turnOf = (corners: readonly Point[]) => {
  let sum = 0;
  let from = corners.at(-1);
  for (const to of corners) {
    sum += from === undefined ? 0 : from.x * to.y - to.x * from.y;
    from = to;
  }
  return sum;
};

type Span = { left: number; right: number };
type Edge = { from: Point; along: number; down: number; reach: number };

/** The edges around a box, each with the box on its positive side. */
const edgesOf = (corners: readonly Point[]): Edge[] => {
  const turn = Math.sign(turnOf(corners));
  return corners.map((from, at) => {
    const to = corners[(at + 1) % corners.length] ?? from;
    const along = turn * (to.x - from.x);
    const down = turn * (to.y - from.y);
    return { from, along, down, reach: Math.hypot(along, down) / 2 };
  });
};

/** The pixels of one row, from `left` up to `right`, in the box or on its edge. */
const spanOf = (edges: readonly Edge[], y: number, across: Span): Span => {
  let { left, right } = across;
  for (const { from, along, down, reach } of edges) {
    const room = along * (y + 0.5 - from.y) + reach;
    const end = from.x - 0.5 + room / down;
    if (down > 0) {
      right = Math.min(right, Math.ceil(end));
    } else if (down < 0) {
      left = Math.max(left, Math.floor(end) + 1);
    } else if (room <= 0) {
      return { left: 0, right: 0 };
    }
  }
  return { left, right };
};

/** The ink drawn inside the corners, in pixels of the text's full colour. */
const drawnInk = (
  withText: Drawing,
  without: Drawing,
  corners: readonly Point[],
) => {
  const edges = edgesOf(corners);
  const xs = corners.map(({ x }) => x);
  const ys = corners.map(({ y }) => y);
  const across = {
    left: Math.max(0, Math.floor(minOf(xs))),
    right: Math.min(withText.width, Math.ceil(maxOf(xs))),
  };
  const bottom = Math.min(withText.height, Math.ceil(maxOf(ys)));
  let sum = 0;
  let strongest = 0;
  const top = Math.max(0, Math.floor(minOf(ys)));
  for (let y = top; y < bottom; y += 1) {
    const { left, right } = spanOf(edges, y, across);
    for (let x = left; x < right; x += 1) {
      const at = (y * withText.width + x) * 4;
      let difference = 0;
      for (let channel = at; channel < at + 3; channel += 1) {
        difference = Math.max(
          difference,
          Math.abs(
            (withText.pixels[channel] ?? 0) - (without.pixels[channel] ?? 0),
          ),
        );
      }
      sum += difference;
      strongest = Math.max(strongest, difference);
    }
  }
  return strongest === 0 ? 0 : sum / strongest;
};

const GROUND = { DARK: "dark", LIGHT: "light", PICTURE: "picture" } as const;
type Ground = (typeof GROUND)[keyof typeof GROUND];

/** What the page draws at a letter's place, the letter itself aside. */
const groundOf = (page: Drawing, zone: Zone): Ground => {
  let darkest = 255;
  let lightest = 0;
  for (let y = zone.top; y < zone.bottom; y += 1) {
    for (let x = zone.left; x < zone.right; x += 1) {
      const value = lightness(page, x, y);
      darkest = Math.min(darkest, value);
      lightest = Math.max(lightest, value);
    }
  }
  if (lightest - darkest >= PLAIN_GROUND) {
    return GROUND.PICTURE;
  }
  return lightest < DARK_GROUND ? GROUND.DARK : GROUND.LIGHT;
};

/** The shares of a zone's rows and columns on which something of the text is drawn. */
const drawnShare = (withText: Drawing, without: Drawing, zone: Zone) => {
  const rows = new Set<number>();
  const columns = new Set<number>();
  for (let y = zone.top; y < zone.bottom; y += 1) {
    for (let x = zone.left; x < zone.right; x += 1) {
      if (differs(withText, without, x, y)) {
        rows.add(y);
        columns.add(x);
      }
    }
  }
  return { rows: rows.size / (zone.bottom - zone.top), columns };
};

/**
 * The share of a zone's columns that hold no text and are filled from top to
 * bottom with another colour than the ground the text stands on.
 */
const filledShare = (
  without: Drawing,
  zone: Zone,
  textColumns: ReadonlySet<number>,
) => {
  const middle = Math.floor((zone.top + zone.bottom) / 2);
  const paper = [...textColumns].map((x) => lightness(without, x, middle));
  const lightestPaper = maxOf(paper);
  let filled = 0;
  for (let x = zone.left; x < zone.right; x += 1) {
    if (textColumns.has(x)) {
      continue;
    }
    let other = true;
    for (let y = zone.top; y < zone.bottom && other; y += 1) {
      other = lightestPaper - lightness(without, x, y) >= PLAIN_GROUND;
    }
    filled += other ? 1 : 0;
  }
  return filled / (zone.right - zone.left);
};

/** The share of the page its pictures cover; overlaps count twice. */
export const pictureShareOf = ({ images }: StyledPage, area: number) => {
  let sum = 0;
  for (let at = 0; at + 3 < images.length; at += 4) {
    const [left = 0, top = 0, right = 0, bottom = 0] = images.subarray(
      at,
      at + 4,
    );
    sum += Math.max(0, right - left) * Math.max(0, bottom - top);
  }
  return area > 0 ? sum / area : 0;
};

const canvasOf = (pdf: PdfDocument, index: number, mostScale = SCALE) => {
  const pageWidth = pdf.width(index);
  const pageHeight = pdf.height(index);
  const wanted = Math.min(
    mostScale,
    Math.sqrt((MAX_PIXELS * 0.99) / (pageWidth * pageHeight)),
  );
  const width = Math.max(1, Math.floor(pageWidth * wanted));
  const height = Math.max(1, Math.floor(pageHeight * wanted));
  return {
    pageHeight,
    area: pageWidth * pageHeight,
    width,
    height,
    // The engine fits the page to the larger of the two ratios.
    scale: Math.max(width / pageWidth, height / pageHeight),
  };
};
type Canvas = ReturnType<typeof canvasOf>;
type Look = {
  canvas: Canvas;
  drawings: Pick<ReturnType<typeof drawingsOf>, "withText" | "without">;
};

const release = ({ buffer }: Uint8Array) => {
  if (buffer instanceof ArrayBuffer) {
    buffer.transfer(0);
  }
};

/**
 * The page drawn with and without its text. One drawing takes up to
 * `4 * MAX_PIXELS` bytes and the collector may keep many pages' worth, so the
 * memory is given back as soon as the page is judged.
 */
const drawingsOf = (
  pdf: PdfDocument,
  index: number,
  { width, height }: Canvas,
) => {
  const withText = pdf.render(index, width, height);
  const without = pdf.renderWithoutText(index, width, height);
  return {
    withText: { pixels: withText, width, height },
    without: { pixels: without, width, height },
    [Symbol.dispose]: () => {
      release(withText);
      release(without);
    },
  };
};

/** The pixels a page's letters hold together, each cut to the page. */
const letterPixels = (
  { glyphs }: StyledPage,
  { width, height, scale }: Canvas,
): number => {
  let sum = 0;
  for (let at = 0; at + 5 < glyphs.length; at += 6) {
    const pixels =
      Math.min(width, (glyphs[at + 4] ?? 0) * scale) *
      Math.min(height, (glyphs[at + 5] ?? 0) * scale);
    // A box without a size is not a number, and would hide the others' cost.
    sum += pixels > LEAST_COST ? pixels : LEAST_COST;
  }
  return sum;
};

/** Letters and digits the page holds for one reason without drawing them. */
const lettersWithheld = (page: StyledPage, reason: Withheld): number => {
  let letters = 0;
  for (const glyph of page.withheld) {
    if (glyph.reason === reason) {
      letters += Array.from(glyph.text).filter((char) =>
        LETTER_OR_DIGIT.test(char),
      ).length;
    }
    glyph.free();
  }
  return letters;
};

type Glyph = { x: number; y: number; width: number; height: number };
/** Read from the page once: each read of a page's field copies it. */
type Letters = Pick<StyledPage, "glyphs" | "ink" | "invisible" | "quads">;

/** The corners of a letter's own box, slanted and turned as the letter is. */
const cornersOf = ({ quads }: Letters, at: number, scale: number): Point[] => {
  const corners: Point[] = [];
  for (let corner = at * 8; corner < at * 8 + 8; corner += 2) {
    corners.push({
      x: (quads[corner] ?? 0) * scale,
      y: (quads[corner + 1] ?? 0) * scale,
    });
  }
  return corners;
};

const glyphAt = ({ glyphs }: Letters, at: number): Glyph => {
  const [x = 0, y = 0, width = 0, height = 0] = glyphs.subarray(
    at * 6 + 2,
    at * 6 + 6,
  );
  return { x, y, width, height };
};

/** The character before (-1) or after (1) a letter, blanks aside. */
const besides = (chars: readonly string[], at: number, step: -1 | 1) => {
  let next = at + step;
  while (chars[next]?.trim() === "") {
    next += step;
  }
  return chars[next] === undefined ? undefined : next;
};

/** The width two characters' boxes share. */
const sharedWidth = (one: Glyph, other: Glyph) =>
  Math.min(one.x + one.width, other.x + other.width) - Math.max(one.x, other.x);

/**
 * The ink, in square points, a word printed into this one adds to a letter's
 * box. The two words meet at one letter each: where more letters overlap, text
 * is set over text and nothing is added.
 */
const seamInk = (page: Letters, chars: readonly string[], at: number) => {
  const own = glyphAt(page, at);
  const overlapping = (from: number, glyph: Glyph) =>
    ([-1, 1] as const).flatMap((step) => {
      const next = besides(chars, from, step);
      if (next === undefined) {
        return [];
      }
      const other = glyphAt(page, next);
      return sharedWidth(glyph, other) >
        SET_CLOSE * Math.min(glyph.width, other.width)
        ? [next]
        : [];
    });
  const [neighbour, ...others] = overlapping(at, own);
  if (
    neighbour === undefined ||
    others.length > 0 ||
    page.invisible[neighbour] === 1 ||
    !LETTER_OR_DIGIT.test(chars[neighbour] ?? "")
  ) {
    return 0;
  }
  const other = glyphAt(page, neighbour);
  const slack = own.height / 20;
  if (
    Math.abs(other.y - own.y) > slack ||
    Math.abs(other.height - own.height) > slack ||
    overlapping(neighbour, other).length > 1
  ) {
    return 0;
  }
  return sharedWidth(own, other) * own.height * (page.ink[neighbour] ?? 0);
};

/** Two drawings of the page at this size. */
const drawingWork = ({ width, height }: Canvas) => 2 * width * height;

type LettersOnPageOptions = {
  pdf: PdfDocument;
  index: number;
  page: StyledPage;
  /**
   * The most work this page may take. Counted in pixels and never in time, so
   * a file has the same outcome on every machine.
   */
  mostWork: number;
};

type PageNotRead =
  /** The page holds more letters than any page may. */
  | { status: "tooComplex" }
  /** The page needs more than `mostWork`. */
  | { status: "overWork" };

/** Judge every letter of one page by the page's own drawing. */
export const lettersOnPage = ({
  pdf,
  index,
  page,
  mostWork,
}: LettersOnPageOptions): LettersOnPage | PageNotRead => {
  const canvas = canvasOf(pdf, index);
  const held = letterPixels(page, canvas);
  let work = drawingWork(canvas) + held;
  if (held > LETTERS_BUDGET) {
    return { status: "tooComplex" };
  }
  if (work > mostWork) {
    return { status: "overWork" };
  }
  const { area, pageHeight, scale } = canvas;
  using looks = new DisposableStack();
  const { withText, without } = looks.use(drawingsOf(pdf, index, canvas));
  const isScan = pictureShareOf(page, area) >= SCAN_SHARE;
  const letters: LetterOnPage[] = [];
  const chars = Array.from(page.text);
  const { glyphs, ink, invisible, quads } = page;
  const own: Letters = { glyphs, ink, invisible, quads };
  const clipped = lettersWithheld(page, Withheld.Clipped);
  let absent = clipped + lettersWithheld(page, Withheld.PaintedOver);
  let unsure = 0;
  // Text the page has no shape for: outside its box or clip, or in its paper's colour.
  let withoutShape = clipped;
  // Blanks, and signs the page draws nothing of, go with the letter before them.
  let previous: LetterOnPage = LETTER_ON_PAGE.SHOWN;

  const zoneOf = (at: number, upright: boolean): Zone | undefined => {
    const [x = 0, y = 0, width = 0, height = 0] = glyphs.subarray(
      at * 6 + 2,
      at * 6 + 6,
    );
    // The box runs from 220 units under the baseline to 880 over it. Every
    // upright letter has ink from the baseline to 500 units, and there the
    // lines above and below do not reach. A mark can stand anywhere in its box,
    // under the baseline as well (`ˏ`).
    const baseline = pageHeight - y - height / 5;
    const inset = width * 0.06;
    const zone: Zone = {
      left: Math.max(0, Math.floor((x + inset) * scale)),
      right: Math.min(withText.width, Math.ceil((x + width - inset) * scale)),
      top: Math.max(
        0,
        Math.floor((baseline - height * (upright ? 5 / 11 : 4 / 5)) * scale),
      ),
      bottom: Math.min(
        withText.height,
        Math.ceil((upright ? baseline : pageHeight - y) * scale),
      ),
    };
    return zone.left < zone.right && zone.top < zone.bottom ? zone : undefined;
  };

  /** The ink of a letter's outline, in square points. */
  const outlineInk = (at: number) =>
    (Math.abs(turnOf(cornersOf(own, at, 1))) / 2) * (ink[at] ?? 0);

  /** How often the ink of a letter's outline its whole box holds. */
  const inkRatio = (at: number, { drawings, canvas: on }: Look) =>
    drawnInk(
      drawings.withText,
      drawings.without,
      cornersOf(own, at, on.scale),
    ) /
    (outlineInk(at) * on.scale ** 2);

  let closer: Look | undefined;
  let closerPixels = 0;

  /** Whether the letter's whole box holds about the ink its outline has. */
  const hasItsInk = (at: number) => {
    if ((ink[at] ?? 0) === 0) {
      return true;
    }
    const outline = outlineInk(at);
    if (!(outline > 0)) {
      return false;
    }
    const { width, height } = glyphAt(own, at);
    let ratio = inkRatio(at, { drawings: { withText, without }, canvas });
    if (ratio < LEAST_INK) {
      return false;
    }
    if (ratio < MOST_INK) {
      return true;
    }
    // No pixel of a thin stroke has the text's full colour, so a small letter
    // seems to hold more ink than it does.
    const looked = Math.max(LEAST_COST, width * height * CLOSE_SCALE ** 2);
    closerPixels += looked;
    if (closerPixels > LETTERS_BUDGET) {
      return false;
    }
    work += looked;
    if (work > mostWork) {
      return false;
    }
    if (closer === undefined) {
      const closeCanvas = canvasOf(pdf, index, CLOSE_SCALE);
      work += drawingWork(closeCanvas);
      if (work > mostWork) {
        return false;
      }
      closer = {
        canvas: closeCanvas,
        drawings: looks.use(drawingsOf(pdf, index, closeCanvas)),
      };
    }
    ratio = inkRatio(at, closer);
    if (ratio < MOST_INK) {
      return ratio >= LEAST_INK;
    }
    return ratio < MOST_INK * (1 + seamInk(own, chars, at) / outline);
  };

  const isDrawn = (char: string, at: number) => {
    const zone = char.trim() === "" ? undefined : zoneOf(at, false);
    return (
      zone !== undefined && drawnShare(withText, without, zone).columns.size > 0
    );
  };

  const judge = (char: string, at: number): LetterOnPage => {
    const upright = isUpright(char);
    const zone = zoneOf(at, upright);
    if (zone === undefined) {
      withoutShape += 1;
      return LETTER_ON_PAGE.ABSENT;
    }
    if (invisible[at] === 1 && !isScan) {
      return LETTER_ON_PAGE.ABSENT;
    }
    if (invisible[at] === 1) {
      // The text layer of a scan stands where the picture shows print. A plain
      // place, light or dark, is one the picture was painted over at.
      return groundOf(without, zone) === GROUND.PICTURE
        ? LETTER_ON_PAGE.SHOWN
        : LETTER_ON_PAGE.UNSURE;
    }
    const drawn = drawnShare(withText, without, zone);
    if (drawn.columns.size > 0) {
      return hasItsInk(at) &&
        (!upright ||
          (drawn.rows >= SHOWN_SHARE &&
            filledShare(without, zone, drawn.columns) < SHOWN_SHARE))
        ? LETTER_ON_PAGE.SHOWN
        : LETTER_ON_PAGE.UNSURE;
    }
    const ground = groundOf(without, zone);
    // The engine has no outline for the letter, or a picture lies at its place.
    if ((ink[at] ?? 0) === 0 || ground === GROUND.PICTURE) {
      return LETTER_ON_PAGE.UNSURE;
    }
    if (ground === GROUND.LIGHT) {
      withoutShape += 1;
    }
    return LETTER_ON_PAGE.ABSENT;
  };

  let at = 0;
  for (const char of chars) {
    if (LETTER_OR_DIGIT.test(char)) {
      previous = judge(char, at);
      absent += previous === LETTER_ON_PAGE.ABSENT ? 1 : 0;
      unsure += previous === LETTER_ON_PAGE.UNSURE ? 1 : 0;
      letters.push(previous);
    } else {
      letters.push(
        previous !== LETTER_ON_PAGE.SHOWN && isDrawn(char, at)
          ? LETTER_ON_PAGE.SHOWN
          : previous,
      );
    }
    at += 1;
  }
  if (work > mostWork) {
    return { status: "overWork" };
  }
  return withoutShape > FEW_LINES
    ? { status: "read", letters, absent, unsure: unsure + withoutShape, work }
    : { status: "read", letters, absent, unsure, work };
};
