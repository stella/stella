/**
 * Find a printed number by the words around it. Block ids are positions and
 * move when a text is parsed again; the words are the act's own and do not.
 *
 * Words are compared by letters and digits alone, case ignored, across block
 * and cell borders. The number itself is compared character by character, and
 * any white space stands for any other: "1,50" is not "150", nor is "1 50".
 */

import { panic } from "better-result";

import { normalizeUnicode } from "@stll/text-normalize";

import { plainTextOf, tableCellPieceId } from "./document-ast";
import type { Block } from "./document-ast";

/** A printed number with the words directly before and after it. */
export type PrintedPlace = {
  before: string;
  printed: string;
  after: string;
};

/** Where a reader draws the number: offsets into one rendered piece. */
export type PrintedPlaceAddress = {
  blockId: string;
  pieceId: string;
  start: number;
  end: number;
};

export type PrintedPlaceLookup =
  | ({ type: "found" } & PrintedPlaceAddress)
  | { type: "missing" }
  /** The words stand there more than once, so they name no single place. */
  | { type: "ambiguous" };

const WORD_CHARACTER = /[\p{L}\p{N}]/u;
const DIGIT = /\p{Nd}/u;
const WHITE_SPACE = /\s+/gu;

/** Each compared character with the offset of the one it came from. */
const foldWords = (text: string): { folded: string; origin: number[] } => {
  let folded = "";
  const origin: number[] = [];
  let offset = 0;
  for (const character of text) {
    for (const part of normalizeUnicode(character, "NFKD").toLowerCase()) {
      if (!WORD_CHARACTER.test(part)) {
        continue;
      }
      folded += part;
      // One entry per UTF-16 unit, as `indexOf` counts them.
      while (origin.length < folded.length) {
        origin.push(offset);
      }
    }
    offset += character.length;
  }
  return { folded, origin };
};

type TextRun = {
  blockId: string;
  pieceId: string;
  text: string;
  /** Where the run begins among the compared characters of all runs. */
  from: number;
  origin: number[];
};

const textRuns = (blocks: readonly Block[]) => {
  const runs: TextRun[] = [];
  let folded = "";
  const add = (blockId: string, pieceId: string, text: string) => {
    const words = foldWords(text);
    runs.push({
      blockId,
      pieceId,
      text,
      from: folded.length,
      origin: words.origin,
    });
    folded += words.folded;
  };
  for (const block of blocks) {
    switch (block.type) {
      case "heading":
      case "paragraph":
        add(block.id, block.id, plainTextOf(block.inlines));
        break;
      case "table":
        for (const [rowIndex, row] of block.rows.entries()) {
          for (const [columnIndex, cell] of row.entries()) {
            add(
              block.id,
              tableCellPieceId({ blockId: block.id, rowIndex, columnIndex }),
              plainTextOf(cell.inlines),
            );
          }
        }
        break;
      case "image":
        break;
      default:
        block satisfies never;
        panic("Unhandled block type");
    }
  }
  return { folded, runs };
};

const withPlainSpace = (text: string) => text.trim().replace(WHITE_SPACE, " ");

/** The address of a match whose number is the one printed, or null. */
const addressOf = (
  runs: readonly TextRun[],
  { at, length, printed }: { at: number; length: number; printed: string },
): PrintedPlaceAddress | null => {
  const run = runs.findLast(
    ({ from, origin }) => from <= at && at < from + origin.length,
  );
  const first = run?.origin.at(at - run.from);
  const last = run?.origin[at - run.from + length - 1];
  if (run === undefined || first === undefined || last === undefined) {
    return null;
  }
  const end = last + 1;
  const whole =
    !DIGIT.test(run.text.charAt(first - 1)) &&
    !DIGIT.test(run.text.charAt(end));
  return whole &&
    withPlainSpace(run.text.slice(first, end)) === withPlainSpace(printed)
    ? { blockId: run.blockId, pieceId: run.pieceId, start: first, end }
    : null;
};

/** One text, prepared once for every place looked up in it. */
export const printedPlaceFinder = (blocks: readonly Block[]) => {
  const { folded, runs } = textRuns(blocks);
  return ({ before, printed, after }: PrintedPlace): PrintedPlaceLookup => {
    const number = foldWords(printed).folded;
    const lead = foldWords(before).folded;
    const words = lead + number + foldWords(after).folded;
    if (number === "" || words === number) {
      return { type: "missing" };
    }
    let found: PrintedPlaceAddress | null = null;
    let at = folded.indexOf(words);
    while (at !== -1) {
      const address = addressOf(runs, {
        at: at + lead.length,
        length: number.length,
        printed,
      });
      if (address !== null) {
        if (found !== null) {
          return { type: "ambiguous" };
        }
        found = address;
      }
      at = folded.indexOf(words, at + 1);
    }
    return found === null ? { type: "missing" } : { type: "found", ...found };
  };
};
