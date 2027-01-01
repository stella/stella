/**
 * Whether a statute text holds a power of ten printed on the line: `10` to
 * the 23rd reads `1023` there, and a model takes it for a number. It is
 * decided on the whole provision, so a window or a snippet of it answers for
 * all of it, and a power the text marks (`10^23`) is not one.
 *
 * The forms are heuristics, measured on passages of Czech and Slovak acts.
 */
import { readerAnchorInlinesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import { lawBlockText } from "@stll/legal-ast/text-gap";
import { normalizeUnicode } from "@stll/text-normalize";

import { corpusBlockTextProjection } from "@/api/lib/case-law/corpus-plain-text";

/**
 * The countries whose statute texts the forms below were measured on. Another
 * country prints units and ranges its own way, so it joins with its own count.
 */
const POWER_COUNTRIES: ReadonlySet<string> = new Set(["CZE", "SVK"]);

const RANGE_DASH = "[-–−]";
const SPACE = String.raw`[ \u00a0\u2009\u202f]?`;
// `10` and one or two more digits. `100` and `1000` are factors of their own,
// as is a number that goes on: a decimal, a thousands group.
const TEN_AND_DIGITS = String.raw`10(?!00?(?!\d))\d{1,2}(?!\d|[.,˙]\d|[ \u00a0]\d{3}(?!\d))`;
const TEN_TO_MINUS = String.raw`10${RANGE_DASH}\d{1,2}(?!\d|[.,˙]\d)`;
// The sign of a product. `·`, `•`, `∙` and `⋅` also open a list item and `*` a
// note, so they need something before them. A full stop has its own form below.
const TIMES = String.raw`×|(?<=[^\s]${SPACE})[·•∙⋅]|(?<=[\d)][ \u00a0])\*|(?<!\S)x(?=[ \u00a0])|(?<=\d)x(?=\d)`;
// A full stop also groups thousands (`12.240`), numbers items and dates, so a
// product needs a sign of its own beside it: `1,2.10` has a comma before the
// stop, and the others a minus or a unit behind.
const COMMA_FACTOR_BEFORE = String.raw`(?<=(?<![\d.])\d+,\d{1,2}${SPACE})`;
const WHOLE_FACTOR_BEFORE = String.raw`(?<=(?<![\d.,])[1-9]\d{0,2}${SPACE})`;
const COUNTED_UNIT_AFTER = String.raw`(?=${SPACE}(?:Hz|Pa|KTJ|CFU|ml?)(?![\p{L}\p{N}]))`;
const DECIMAL_BEFORE = String.raw`(?<=\d[.,]\d+[ \u00a0])`;
// A measure or a resolution: `148 x 105 mm`, `74 mm × 105 mm`, `1280 × 1024`.
const SIZE_BEFORE = String.raw`(?<=(?<![\d.,]|\d[ \u00a0])\d{2,3}(?:${SPACE}mm)?${SPACE})`;
const MEASURE_AFTER = String.raw`(?=.${SPACE}\d+${SPACE}[cm]m(?![\p{L}\p{N}]))`;
const LONG_NUMBER_BEFORE = String.raw`(?<=\d{4}${SPACE})`;
// The sides of A7 and A6, which need no unit to be known.
const PAPER_SIZE = String.raw`(?<=(?<![\d.,])(?:74|148)${SPACE})(?=.${SPACE}105(?!\d))`;
const ORDINARY_PRODUCT = String.raw`${SIZE_BEFORE}${MEASURE_AFTER}|${LONG_NUMBER_BEFORE}|${PAPER_SIZE}`;

export type PowerForm =
  "product" | "productAfterFullStop" | "negativePower" | "beforeUnit";

/** Each form of a power on the line, by name. */
export const POWER_FORMS = {
  product: new RegExp(
    String.raw`(?!${ORDINARY_PRODUCT})(?:${TIMES}|${DECIMAL_BEFORE}X)${SPACE}${TEN_AND_DIGITS}|(?:${TIMES}|(?<=\d${SPACE})[xX])${SPACE}${TEN_TO_MINUS}`,
    "gu",
  ),
  productAfterFullStop: new RegExp(
    String.raw`${COMMA_FACTOR_BEFORE}\.${SPACE}(?:${TEN_AND_DIGITS}|${TEN_TO_MINUS})|${WHOLE_FACTOR_BEFORE}\.${SPACE}(?:10${RANGE_DASH}[2-9](?!\d|[.,]\d)|(?:${TEN_AND_DIGITS}|${TEN_TO_MINUS})${COUNTED_UNIT_AFTER})`,
    "gu",
  ),
  // Alone, only what no ascending range can be: `10-3`, never `10-12`.
  negativePower: new RegExp(
    String.raw`(?<![\p{L}\d.,/–−-]|[.§][ \u00a0])10${RANGE_DASH}[1-9](?:(?![\p{L}\d/]|[.,]\d)|(?=(?:Pa|Hz|Bq|T|k?g|[cdmk]?m[23]?)(?![\p{L}\p{N}])))`,
    "gu",
  ),
  // Units whose laws count in powers; `106 W` is a person at work.
  beforeUnit: new RegExp(
    String.raw`(?<![\p{L}\d,]|\d[ \u00a0]|(?<!\d)0\.)${TEN_AND_DIGITS}${SPACE}(?:Pa|Hz|Bq|Gy|KTJ|CFU)(?![\p{L}\p{N}])`,
    "gu",
  ),
} as const satisfies Record<PowerForm, RegExp>;

const powersIn = (text: string): number[] =>
  Object.values(POWER_FORMS).flatMap((form) =>
    [...text.matchAll(form)].map(({ index }) => index),
  );

/** A whole provision: its blocks, or its text where no blocks are at hand. */
type ProvisionWords = string | readonly Block[];

/** Every form holds a ten, and few blocks of an act do. */
const holdsTen = (text: string): boolean => text.includes("10");

const holdsPower = (words: ProvisionWords): boolean => {
  if (typeof words === "string") {
    return holdsTen(words) && powersIn(words).length > 0;
  }
  const printed = corpusBlockTextProjection(words, "law");
  return words
    .filter((block) => holdsTen(printed(block)))
    .some((block) => powersIn(lawBlockText(block).text).length > 0);
};

type PowerOnLineOptions = {
  country: string;
  /** Every provision an answer shows words of, each whole. */
  provisions: readonly ProvisionWords[];
};

export const powerOnLine = ({
  country,
  provisions,
}: PowerOnLineOptions): boolean =>
  POWER_COUNTRIES.has(country) && provisions.some(holdsPower);

const INVISIBLE = /\p{Cf}|<[!/]?[a-z-][^<>]*>/giu;
// Spaces, brackets, quotation marks and the signs of markup. A full stop, a
// comma, a bar or a word between two numbers keeps them two.
const TEN_IN_PARTS =
  /(?<!\d)10([\p{Z}\p{C}\p{M}\p{Ps}\p{Pe}\p{Pi}\p{Pf}\p{Sk}\p{Pd}−+\\*_~$'"]*)(\d{1,2})(?!\d|[.,]\d)/gu;

/**
 * Each number in one spelling: `3 000` and `3.000` as `3000`, and a ten beside
 * one or two digits as `106` or `10-3`, whatever parts them (`10^{6}`, `10 6`).
 * What angle brackets hold is read by itself: it may be a placeholder.
 */
const numbersIn = (text: string): Set<string> => {
  const words = normalizeUnicode(text, "NFKC");
  return new Set(
    [
      words.replaceAll(INVISIBLE, ""),
      ...[...words.matchAll(INVISIBLE)].map(([hidden]) =>
        hidden.replaceAll(/[<>\p{Cf}]/gu, ""),
      ),
    ]
      // A bar keeps two numbers two.
      .join("|")
      // `3.106` may be a product, so it is no thousands group.
      .replaceAll(/(?<=\d)(?: |\.(?!10[1-9]))(?=\d{3}(?!\d))/gu, "")
      .replaceAll(
        TEN_IN_PARTS,
        (_hit, between: string, digits: string) =>
          `10${/[\p{Pd}−]/u.test(between) ? "-" : ""}${digits}`,
      )
      .replaceAll(
        /(?<=\d) ?e ?([+\p{Pd}−]?)(?=\d)/giu,
        (_hit, sign: string) => `e${/[\p{Pd}−]/u.test(sign) ? "-" : sign}`,
      )
      .match(/10-\d+|\d+(?:[.,]\d+)?(?:e[+-]?\d+)?/gu),
  );
};

/** `106`, `10-3`, `3.106`: what a power on the line looks like. */
const TEN_AND_MORE = /(?:^|[.,])10(?:-\d+|(?!00?$)\d{1,2})$/u;

/** Digits of another script, and a character written as its code. */
const unreadIn = (text: string): Set<string> =>
  new Set(normalizeUnicode(text, "NFKC").match(/[^\P{N}0-9]|&#?\w+;/gu));

/** A text without its powers on the line and the factors before them. */
const withoutPowers = (text: string): string => {
  // By code unit, as the matches are counted.
  const kept = text.split("");
  for (const form of Object.values(POWER_FORMS)) {
    for (const { 0: hit, index } of text.matchAll(form)) {
      let start = index;
      while (/[\d., \u00a0\u2009\u202f]/u.test(text.charAt(start - 1))) {
        start -= 1;
      }
      kept.fill("|", start, index + hit.length);
    }
  }
  return kept.join("");
};

/**
 * Whether `next` brings in a number that neither `previous` held nor `text`
 * states outside its powers: one read off a power, or calculated from it.
 * Beside a power the forms know may stand one they do not (`5 × 105 až 106`),
 * so a ten and its digits are never clearly stated there. What cannot be read
 * as a number counts as one.
 */
export const bringsDoubtfulNumber = (
  text: string,
  { next, previous }: { next: string; previous: string },
): boolean => {
  const outsidePowers = withoutPowers(text);
  if (outsidePowers === text) {
    return false;
  }
  const stated = new Set(
    [...numbersIn(outsidePowers)].filter(
      (number) => !TEN_AND_MORE.test(number),
    ),
  );
  return (
    !numbersIn(next).isSubsetOf(numbersIn(previous).union(stated)) ||
    !unreadIn(next).isSubsetOf(unreadIn(previous))
  );
};

/** An act cut at its headings; words before the first are a unit too. */
export const splitAtHeadings = (blocks: readonly Block[]): Block[][] => {
  const units: Block[][] = [];
  for (const block of blocks) {
    const open = units.at(-1);
    if (block.type === "heading" || open === undefined) {
      units.push([block]);
    } else {
      open.push(block);
    }
  }
  return units;
};

/** Each anchor a place in `block` can have: its own, and in a table a cell's. */
const anchorsOf = (block: Block): string[] => [
  block.anchorId,
  ...readerAnchorInlinesOf(block).map(({ anchorId }) => anchorId),
];

/** The provisions of an act that hold any of `anchors`, each whole. */
export const provisionsHolding = (
  blocks: readonly Block[],
  anchors: ReadonlySet<string>,
): Block[][] =>
  splitAtHeadings(blocks).filter((unit) =>
    unit.some((block) => anchorsOf(block).some((id) => anchors.has(id))),
  );

/** A stretch of an act's text that answers for a power on the line. */
export type PowerSpan = { start: number; end: number };

/** How far a power in a text without provisions reaches, to either side. */
const FLAT_TEXT_NEIGHBOUR_CHARS = 2000;
/** How far past its predecessor a block is looked for: bounds a long act. */
const BLOCK_SEARCH_CHARS = 10_000;

type PowerSpansOptions = {
  country: string;
  /** The act's whole text, as its windows are cut from it. */
  text: string;
  /** The blocks the text was read from; null for a text without structure. */
  blocks: readonly Block[] | null;
};

/**
 * The provisions of an act's text that hold a power, as offsets into it. A
 * provision that cannot be placed in the text stands for the whole of it: the
 * note may then be one too many, never one too few.
 */
export const powerSpans = ({
  blocks,
  country,
  text,
}: PowerSpansOptions): PowerSpan[] => {
  if (!POWER_COUNTRIES.has(country)) {
    return [];
  }
  if (blocks === null) {
    return powersIn(text).map((at) => ({
      start: at - FLAT_TEXT_NEIGHBOUR_CHARS,
      end: at + FLAT_TEXT_NEIGHBOUR_CHARS,
    }));
  }
  const units = splitAtHeadings(blocks).map((unit) => ({
    power: holdsPower(unit),
    unit,
  }));
  if (!units.some(({ power }) => power)) {
    return [];
  }
  const printed = corpusBlockTextProjection(blocks, "law");
  let cursor = 0;
  const spans: PowerSpan[] = [];
  for (const { power, unit } of units) {
    let start: number | null = null;
    let complete = true;
    for (const block of unit) {
      const words = printed(block);
      const ahead = text
        .slice(cursor, cursor + words.length + BLOCK_SEARCH_CHARS)
        .indexOf(words);
      if (ahead === -1) {
        complete = false;
        continue;
      }
      start ??= cursor + ahead;
      cursor += ahead + words.length;
    }
    if (power) {
      spans.push(
        complete && start !== null
          ? { start, end: cursor }
          : { start: 0, end: text.length },
      );
    }
  }
  return spans;
};

/** Whether one window of that text shows part of such a provision. */
export const powerInWindow = (
  spans: readonly PowerSpan[],
  { start, text }: { start: number; text: string },
): boolean =>
  spans.some((span) => span.start < start + text.length && span.end > start);

const SNIPPET_CUT = /…|\.\.\./gu;

/**
 * The same for a search snippet, which comes without the provision it was cut
 * from. A cut may have parted `×` from its power, so a piece that opens with
 * one is read as if the sign stood before it.
 */
export const powerInSnippet = (country: string, snippet: string): boolean =>
  powerOnLine({
    country,
    provisions: snippet
      .split(SNIPPET_CUT)
      .map((piece) => `× ${piece.trimStart()}`),
  });

/** A passage a reader marked, and the block it stands in now, if any. */
export type MarkedPassage = { anchorId: string | null; quote: string };

type PowerInMarksOptions = {
  country: string;
  blocks: readonly Block[];
  marks: readonly MarkedPassage[];
};

/**
 * The same for the marks on an act: each answers for the whole provision it
 * stands in, and one without a place for its own words.
 */
export const powerInMarks = ({
  blocks,
  country,
  marks,
}: PowerInMarksOptions): boolean => {
  const held = new Set<string>(blocks.flatMap(anchorsOf));
  const isPlaced = (anchorId: string | null): anchorId is string =>
    anchorId !== null && held.has(anchorId);
  const marked = new Set(
    marks.map(({ anchorId }) => anchorId).filter(isPlaced),
  );
  return (
    powerOnLine({ country, provisions: provisionsHolding(blocks, marked) }) ||
    marks.some(
      ({ anchorId, quote }) =>
        !isPlaced(anchorId) && powerInSnippet(country, quote),
    )
  );
};
