/**
 * Where a quotation is open.
 *
 * Decisions quote other decisions and statutes with their numbers, so a
 * reader that names paragraphs by the court's own numbers has to know from
 * where on a number may be a quoted one. Marks are never paired across
 * blocks: that would be a guess. This module says only from which block on a
 * quotation is open; what to name is each reader's decision.
 *
 * One set of marks and pairs serves every source. A mark glued between two
 * letters (`Gesetz'Auszug`) cannot be told from an apostrophe and is read as
 * one.
 */

import { panic } from "better-result";

import type { Block } from "./document-ast.js";

/**
 * The closed set of quotation marks:
 * `„ “ ” " « » ‹ › ‚ ‘ ’ '` and the typed forms `,,` and `''`.
 */
const QUOTATION_TOKEN_RE = /,,|''|[„“”"«»‹›‚‘’']/gu;
const LETTER_RE = /^\p{L}$/u;
const WORD_CHAR_RE = /^[\p{L}\p{N}]$/u;
/** A German genitive or plural of a word ending in these takes a bare apostrophe. */
const GERMAN_APOSTROPHE_ENDING_RE = /^[sxz]$/iu;
const OPENER_BEFORE_RE = /^[\s([{\p{Pd}]$/u;
/** After a digit or a symbol, `"`, `”` and `''` may be an inch or a second. */
const UNIT_LIKE_CLOSER_BEFORE_RE = /^[\p{L}.,;!?)…]$/u;

/**
 * The openers each mark can close. `’` and `'` are missing: they are also the
 * apostrophe and the minute or foot sign, so they never prove a closed pair.
 */
const CLOSES_OPENER: Readonly<Record<string, readonly string[]>> = {
  "“": ["„"],
  "”": ["„", "“"],
  "‘": ["‚"],
  "''": [",,"],
  '"': ['"'],
  "«": ["»"],
  "»": ["«"],
  "‹": ["›"],
  "›": ["‹"],
};

const charBefore = (text: string, start: number): string =>
  Array.from(text.slice(Math.max(0, start - 2), start)).at(-1) ?? "";

const charAfter = (text: string, end: number): string =>
  Array.from(text.slice(end, end + 2)).at(0) ?? "";

const isApostrophe = (before: string, after: string): boolean =>
  (LETTER_RE.test(before) && LETTER_RE.test(after)) ||
  (GERMAN_APOSTROPHE_ENDING_RE.test(before) && !WORD_CHAR_RE.test(after));

/**
 * Whether a text holds a quotation mark outside a properly nested pair. Only a
 * mark that cannot be read otherwise closes a quotation; every unclear mark
 * counts as open.
 */
const hasOpenQuotationMark = (text: string): boolean => {
  const openers: string[] = [];
  let openSingles = 0;

  for (const { 0: mark, index } of text.matchAll(QUOTATION_TOKEN_RE)) {
    const before = charBefore(text, index);
    const after = charAfter(text, index + mark.length);

    switch (mark) {
      case "’":
      case "'": {
        if (openSingles > 0 || !isApostrophe(before, after)) {
          return true;
        }
        continue;
      }
      case "„":
      case "‚":
      case ",,": {
        openers.push(mark);
        openSingles += mark === "‚" ? 1 : 0;
        continue;
      }
      case "”":
      case "''": {
        if (!UNIT_LIKE_CLOSER_BEFORE_RE.test(before)) {
          return true;
        }
        break;
      }
      default: {
        if (before === "" || OPENER_BEFORE_RE.test(before)) {
          openers.push(mark);
          continue;
        }
        if (mark === '"' && !UNIT_LIKE_CLOSER_BEFORE_RE.test(before)) {
          return true;
        }
      }
    }

    const opener = openers.pop();
    if (
      opener === undefined ||
      WORD_CHAR_RE.test(after) ||
      CLOSES_OPENER[mark]?.includes(opener) !== true
    ) {
      return true;
    }
    openSingles -= opener === "‚" ? 1 : 0;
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
