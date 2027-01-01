/**
 * Where a quotation is open.
 *
 * Decisions quote other decisions and statutes with their numbers, so a
 * reader that names paragraphs by the court's own numbers has to know from
 * where on a number may be a quoted one. Marks are never paired across
 * blocks: that would be a guess. This module says only from which block on a
 * quotation is open; what to name is each reader's decision.
 *
 * One set of marks and pairs serves every source. Two tables decide: `MARKS`
 * says what a mark can be, `markPlace` what the place it is printed in allows.
 *
 * | before the mark                   | behind: end, space, closing sign | behind: other |
 * | --------------------------------- | -------------------------------- | ------------- |
 * | start, space, bracket, dash       | unclear                          | opens         |
 * | letter, `*`, digit, closing sign  | closes                           | unclear       |
 * | anything else (`:`, `=`, `/`)     | unclear                          | unclear       |
 *
 * A mark in an unclear place leaves the quotation open. So does `”`, `"` or
 * `''` where it may be an inch, a second or part of a symbol: after a digit,
 * `]` or `*`, and after a letter that is a word of its own (`Winkel α”`).
 *
 * Known limits that end a quotation, where the common reading is taken: a mark
 * between two letters (`Gesetz'Auszug`) or after s, x or z before a space is an
 * apostrophe; `“` after a digit (`5“`) is a closing mark.
 *
 * Known limits that leave it open although the mark is a true end: `”`, `"` or
 * `''` after a digit (`"§ 2"`), printed like the inch in
 * `"Der 15" Bildschirm zeigt:`; a hyphen behind (`"Kickback"-Zahlungen`); a
 * sign such as `%` before (`„mehr als 20 %“ sind`); `”`, `"` or `''` after a
 * single letter (`"Anlage B".`); a word end typed with a separate accent
 * (`Cafe` + U+0301).
 */

import { panic } from "better-result";

import { normalizeUnicode } from "@stll/text-normalize";

import type { Block } from "./document-ast.js";

type MarkRule = {
  /** `by-place`: the same sign also closes, so its place decides. */
  readonly opens: "always" | "by-place" | "never";
  /** The openers it closes; empty when it never proves a closed pair. */
  readonly closes: readonly string[];
  /** What else the sign can be. */
  readonly alsoReads?: "unit" | "apostrophe";
};

/** The closed set of quotation marks, typed forms first. */
const MARKS = new Map<string, MarkRule>([
  [",,", { opens: "always", closes: [] }],
  ["''", { opens: "never", closes: [",,"], alsoReads: "unit" }],
  ["„", { opens: "always", closes: [] }],
  ["‚", { opens: "always", closes: [] }],
  ["“", { opens: "by-place", closes: ["„"] }],
  ["”", { opens: "never", closes: ["„", "“"], alsoReads: "unit" }],
  ['"', { opens: "by-place", closes: ['"'], alsoReads: "unit" }],
  ["‘", { opens: "by-place", closes: ["‚"] }],
  ["«", { opens: "by-place", closes: ["»"] }],
  ["»", { opens: "by-place", closes: ["«"] }],
  ["‹", { opens: "by-place", closes: ["›"] }],
  ["›", { opens: "by-place", closes: ["‹"] }],
  ["’", { opens: "never", closes: [], alsoReads: "apostrophe" }],
  ["'", { opens: "never", closes: [], alsoReads: "apostrophe" }],
]);

/** Marks printed next to each other share what stands before and behind them. */
const MARK_RUN_RE = new RegExp(`(?:${[...MARKS.keys()].join("|")})+`, "gu");
const MARK_RE = new RegExp([...MARKS.keys()].join("|"), "gu");

const LETTER_RE = /\p{L}$/u;
const STARTS_WITH_LETTER_RE = /^\p{L}/u;
/**
 * A German genitive or plural of a word ending in these takes a bare
 * apostrophe. The rule holds for every source: other languages rarely print a
 * single mark there, and one that opens a quotation is told by what follows.
 */
const GERMAN_APOSTROPHE_ENDING_RE = /[sxz]$/iu;
const OPENING_PLACE_RE = /(?:^|[\s([{\p{Pd}])$/u;
/** `*` stands for the letters of a name the court left out (`„F*“`). */
const CLOSING_PLACE_RE = /[\p{L}\p{N}*.,;!?)\]…]$/u;
/** After a digit, `]` or `*`, a unit-like mark may be an inch or a second. */
const UNIT_PLACE_RE = /[\p{N}*\]]$/u;
/**
 * A Latin or Greek letter that is a word of its own may be a symbol, and the
 * mark behind it part of that symbol. A dash joins it to a word only when it
 * stands behind one (`Typ-S`, not `Winkel -α`).
 */
const LONE_LETTER_RE =
  /(?<![\p{L}\p{M}\p{N}’']|[\p{L}\p{M}\p{N}]\p{Pd})[\p{Script=Latin}\p{Script=Greek}]$/u;
const BEHIND_AN_END_RE = /^(?:$|[\s.,;:!?)\]}…])/u;
/** An ellipsis stands behind an end as well as at the start of a quotation. */
const ELLIPSIS_RE = /^(?:…|\.\.\.)/u;

/** Characters read before a mark: a letter and what stands before it. */
const LOOKBEHIND = 4;
/** Characters read behind a mark: enough for a typed ellipsis. */
const LOOKAHEAD = 3;

const ANY_LETTER_RE = /\p{L}/gu;
const MODIFIER_LETTER_RE = /^\p{Lm}$/u;

/**
 * Whether print uses a letter as a unit, a sign or a note mark: a raised
 * letter, or one that Unicode keeps only as another form of a single letter
 * (`º`, `ª`, the micro, Kelvin, Ångström and ohm signs). A ligature stands for
 * several letters and stays one.
 */
const isSignLetter = (letter: string): boolean => {
  const plain = normalizeUnicode(letter, "NFKC");
  return (
    MODIFIER_LETTER_RE.test(letter) ||
    (plain !== letter && Array.from(plain).length === 1)
  );
};

/** The text around a mark, with every letter used as a sign read as `°`. */
const readSigns = (text: string): string =>
  text.replace(ANY_LETTER_RE, (letter) =>
    isSignLetter(letter) ? "°" : letter,
  );

type MarkPlace = "opens" | "closes" | "unclear";

type MarkContext = {
  /** The text before the mark, up to `LOOKBEHIND`; empty at the start. */
  readonly before: string;
  /** The text behind the mark, up to `LOOKAHEAD`. */
  readonly behind: string;
};

const markPlace = ({ before, behind }: MarkContext): MarkPlace => {
  const behindAnEnd = BEHIND_AN_END_RE.test(behind);
  if (OPENING_PLACE_RE.test(before)) {
    return !behindAnEnd || ELLIPSIS_RE.test(behind) ? "opens" : "unclear";
  }
  return CLOSING_PLACE_RE.test(before) && behindAnEnd ? "closes" : "unclear";
};

const isApostrophe = (
  { before, behind }: MarkContext,
  standsAlone: boolean,
): boolean =>
  BEHIND_AN_END_RE.test(behind)
    ? GERMAN_APOSTROPHE_ENDING_RE.test(before) && !ELLIPSIS_RE.test(behind)
    : standsAlone &&
      LETTER_RE.test(before) &&
      STARTS_WITH_LETTER_RE.test(behind);

/** Whether a unit-like mark may be something else than a closing mark. */
const mayBeUnit = ({ before }: MarkContext): boolean =>
  UNIT_PLACE_RE.test(before) || LONE_LETTER_RE.test(before);

/**
 * Whether a text holds a quotation mark outside a properly nested pair. Only a
 * mark that cannot be read otherwise closes a quotation; every unclear mark
 * counts as open.
 */
const hasOpenQuotationMark = (text: string): boolean => {
  const openers: string[] = [];
  let openSingles = 0;

  for (const { 0: run, index } of text.matchAll(MARK_RUN_RE)) {
    const end = index + run.length;
    const behind = readSigns(text.slice(end, end + LOOKAHEAD));
    let before = readSigns(text.slice(Math.max(0, index - LOOKBEHIND), index));

    for (const { 0: mark, index: position } of run.matchAll(MARK_RE)) {
      const rule = MARKS.get(mark) ?? panic("Quotation mark without a rule");
      const context = { before, behind };

      if (rule.alsoReads === "apostrophe") {
        // An apostrophe stands directly behind its word.
        if (
          openSingles > 0 ||
          position > 0 ||
          !isApostrophe(context, run === mark)
        ) {
          return true;
        }
        continue;
      }

      const place = rule.opens === "always" ? "opens" : markPlace(context);
      if (place === "opens" && rule.opens !== "never") {
        openers.push(mark);
        openSingles += mark === "‚" ? 1 : 0;
        // What stands behind an opener is the start of its quotation.
        before = "";
        continue;
      }

      const opener = openers.pop();
      if (
        place !== "closes" ||
        opener === undefined ||
        !rule.closes.includes(opener) ||
        (rule.alsoReads === "unit" && mayBeUnit(context))
      ) {
        return true;
      }
      openSingles -= opener === "‚" ? 1 : 0;
    }
  }
  return openers.length > 0;
};

/**
 * The first block, in reading order, that leaves a quotation open: from it to
 * the end of the document a printed number may be a quoted one. `undefined`
 * when every mark is part of a pair closed within its own text. Every text is
 * read alone: a heading, a paragraph, a list item, a note, an image, each
 * line of a table cell.
 */
export const firstOpenQuotationBlock = (
  blocks: readonly Block[],
): number | undefined => {
  for (const [blockIndex, block] of blocks.entries()) {
    switch (block.type) {
      case "table": {
        if (
          block.rows.some((row) =>
            // Each paragraph or line of a cell is a text of its own.
            row.some((cell) =>
              cell.plainText.split("\n").some(hasOpenQuotationMark),
            ),
          )
        ) {
          return blockIndex;
        }
        break;
      }
      case "heading":
      case "paragraph":
      case "image": {
        if (hasOpenQuotationMark(block.plainText)) {
          return blockIndex;
        }
        break;
      }
      default: {
        block satisfies never;
        return panic("Unhandled block type");
      }
    }
  }
  return undefined;
};
