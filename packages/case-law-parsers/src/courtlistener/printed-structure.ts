// parser-output-unchanged: a note's place and label are passed by name instead of spread; same mark.
// parser-output-unchanged: passes on the statute text gap, an inline no decision parser writes; every other inline is read as before.
/**
 * The structure one column of an opinion prints, as a list in reading order:
 * its opinions, notes and their calls, page numbers, headings, set-apart
 * paragraphs, tables and images. Headings and cells are named by their words,
 * notes, pages and calls by their labels, and each stands at the number of
 * words printed before it.
 *
 * Only what is printed is named, and the class the publisher gave an opinion.
 * How the parse proved it, and the identifiers each conversion makes up,
 * differ between columns that read the same.
 */
import { panic } from "better-result";

import {
  type Block,
  type Inline,
  type ParagraphRole,
  plainTextOf,
} from "@stll/legal-ast/document-ast";

import { type ColumnWork, spendWork } from "./column-work";
import type { TextUnit } from "./outcome";
import { comparableText, sizeOf } from "./text-coverage";

/** Roles of running text. Any other role sets its paragraph apart. */
const RUNNING_TEXT_ROLES: ReadonlySet<ParagraphRole> = new Set([
  "argumentation",
  "dissent",
  "unknown",
]);

/** What a column prints at one place among its words. */
export type PrintedMark = {
  readonly mark: string;
  /** Words of the whole column that begin before it. */
  readonly wordsBefore: number;
};

/**
 * The notes of `units` by the address a call links to: place and label. Null
 * if the work ends first.
 */
const notesByHref = (
  units: readonly TextUnit[],
  work: ColumnWork,
): ReadonlyMap<string, readonly [place: number, label: string]> | null => {
  const notes = new Map<string, readonly [place: number, label: string]>();
  for (const { blocks } of units) {
    if (!spendWork(work, 1 + blocks.length)) {
      return null;
    }
    for (const block of blocks) {
      const note = "note" in block ? block.note : undefined;
      if (note?.noteId !== undefined) {
        const href = `#${encodeURIComponent(note.noteId)}`;
        if (!notes.has(href)) {
          notes.set(href, [notes.size + 1, note.label]);
        }
      }
    }
  }
  return notes;
};

type PrintedStructureOptions = {
  readonly units: readonly TextUnit[];
  /** Blocks left out of the structure. Their words still count. */
  readonly leftOut: ReadonlySet<Block>;
  readonly work: ColumnWork;
};

/** The marks `units` print, or null if the work ends first. */
export const printedStructure = ({
  leftOut,
  units,
  work,
}: PrintedStructureOptions): readonly PrintedMark[] | null => {
  const notes = notesByHref(units, work);
  if (notes === null) {
    return null;
  }
  const marks: PrintedMark[] = [];
  /** Words of the blocks and cells read whole. */
  let words = 0;
  /** A mark of the text being read, at the letters printed before it. */
  let placed: { readonly mark: string; readonly letters: number }[] = [];
  let letters = 0;
  const wordsOf = (text: string): readonly string[] =>
    comparableText(text, work)?.tokens ?? [];
  const mark = (...parts: readonly unknown[]) => {
    if (spendWork(work, 1)) {
      placed.push({ mark: JSON.stringify(parts), letters });
    }
  };
  const readInlines = (inlines: readonly Inline[]) => {
    for (const inline of inlines) {
      if (!spendWork(work, 1)) {
        return;
      }
      switch (inline.type) {
        case "text":
          letters += sizeOf(wordsOf(inline.text));
          break;
        case "line-break":
          break;
        case "page-anchor":
          mark("page", inline.label);
          break;
        case "gap":
          mark("gap", inline.kind);
          break;
        case "link": {
          const note = notes.get(inline.href);
          if (note === undefined) {
            mark("link", wordsOf(plainTextOf(inline.children)));
          } else {
            const [place, label] = note;
            mark("call", place, label);
          }
          readInlines(inline.children);
          break;
        }
        case "bold":
        case "italic":
        case "underline":
        case "superscript":
        case "subscript":
        case "citation":
          readInlines(inline.children);
          break;
        default:
          inline satisfies never;
          panic("Unhandled inline");
      }
    }
  };
  /**
   * Places the marks read since the last text by the words of `tokens`, the
   * text they were read in. Letters place them, so a word that markup or a
   * line break splits is still one word.
   */
  const placeMarks = (tokens: readonly string[]) => {
    let begun = 0;
    let lettersBegun = 0;
    for (const { letters: before, mark: printed } of placed) {
      for (
        let token = tokens[begun];
        token !== undefined && lettersBegun < before;
        token = tokens[begun]
      ) {
        lettersBegun += sizeOf([token]);
        begun += 1;
      }
      marks.push({ mark: printed, wordsBefore: words + begun });
    }
    words += tokens.length;
    placed = [];
    letters = 0;
  };
  const readBlock = (block: Block) => {
    switch (block.type) {
      case "heading": {
        const tokens = wordsOf(block.plainText);
        mark("heading", block.level, tokens);
        readInlines(block.inlines);
        placeMarks(tokens);
        break;
      }
      case "paragraph": {
        const { inlines, listDepth, note, number, plainText, role } = block;
        if (note !== undefined) {
          mark("note", note.label);
        }
        if (
          listDepth !== undefined ||
          number !== undefined ||
          (role !== undefined && !RUNNING_TEXT_ROLES.has(role))
        ) {
          mark("paragraph", role, listDepth, number);
        }
        readInlines(inlines);
        placeMarks(wordsOf(plainText));
        break;
      }
      case "table":
        mark("table", block.note?.label);
        for (const row of block.rows) {
          mark("row");
          for (const { inlines, plainText } of row) {
            if (work.status === "spent") {
              return;
            }
            const tokens = wordsOf(plainText);
            mark("cell", tokens);
            readInlines(inlines);
            placeMarks(tokens);
          }
        }
        placeMarks([]);
        break;
      case "image":
        mark("image", block.src);
        placeMarks(wordsOf(block.plainText));
        break;
      default:
        block satisfies never;
        panic("Unhandled block");
    }
  };
  for (const { blocks, domType, kind, position } of units) {
    // Placed with the first block that is not left out.
    if (blocks.some((block) => !leftOut.has(block))) {
      mark("unit", kind, position, domType);
    }
    for (const block of blocks) {
      if (work.status === "spent") {
        return null;
      }
      if (leftOut.has(block)) {
        words += wordsOf(block.plainText).length;
      } else {
        readBlock(block);
      }
    }
  }
  return work.status === "spent" ? null : marks;
};
