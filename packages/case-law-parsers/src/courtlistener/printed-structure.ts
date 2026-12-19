/**
 * The structure one column of an opinion prints, as a list in reading order:
 * its opinions, notes and their calls, page numbers, headings, set-apart
 * paragraphs, tables and images. Headings and cells are named by their words,
 * notes and pages by their labels, a call by its note and the word before it.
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
import { comparableText } from "./text-coverage";

/** Roles of running text. Any other role sets its paragraph apart. */
const RUNNING_TEXT_ROLES: ReadonlySet<ParagraphRole> = new Set([
  "argumentation",
  "dissent",
  "unknown",
]);

/** The notes of `units` by the address a call links to: place and label. */
const notesByHref = (
  units: readonly TextUnit[],
): ReadonlyMap<string, readonly [place: number, label: string]> => {
  const notes = new Map<string, readonly [place: number, label: string]>();
  for (const block of units.flatMap(({ blocks }) => blocks)) {
    const note = "note" in block ? block.note : undefined;
    if (note?.noteId !== undefined) {
      const href = `#${encodeURIComponent(note.noteId)}`;
      if (!notes.has(href)) {
        notes.set(href, [notes.size + 1, note.label]);
      }
    }
  }
  return notes;
};

/** The marks `units` print, or null if the work ends first. */
export const printedStructure = (
  units: readonly TextUnit[],
  work: ColumnWork,
): readonly string[] | null => {
  const notes = notesByHref(units);
  const marks: string[] = [];
  /** The running text last read: a call is placed by its last word. */
  let before = "";
  const wordsOf = (text: string): readonly string[] =>
    comparableText(text, work)?.tokens ?? [];
  const mark = (...parts: readonly unknown[]) => {
    if (spendWork(work, 1)) {
      marks.push(JSON.stringify(parts));
    }
  };
  const readInlines = (inlines: readonly Inline[]) => {
    for (const inline of inlines) {
      switch (inline.type) {
        case "text":
          before = inline.text.trim() === "" ? before : inline.text;
          break;
        case "line-break":
          break;
        case "page-anchor":
          mark("page", inline.label);
          break;
        case "link": {
          const note = notes.get(inline.href);
          if (note === undefined) {
            mark("link", wordsOf(plainTextOf(inline.children)));
            readInlines(inline.children);
          } else {
            mark("call", ...note, wordsOf(before).at(-1));
          }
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
  const readBlock = (block: Block) => {
    switch (block.type) {
      case "heading":
        mark("heading", block.level, wordsOf(block.plainText));
        readInlines(block.inlines);
        break;
      case "paragraph": {
        const { inlines, listDepth, note, number, role } = block;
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
        break;
      }
      case "table":
        mark("table", block.note?.label);
        for (const row of block.rows) {
          mark("row");
          for (const { inlines, plainText } of row) {
            mark("cell", wordsOf(plainText));
            readInlines(inlines);
          }
        }
        break;
      case "image":
        mark("image", block.src);
        break;
      default:
        block satisfies never;
        panic("Unhandled block");
    }
  };
  for (const { blocks, domType, kind, position } of units) {
    mark("unit", kind, position, domType);
    for (const block of blocks) {
      if (work.status === "spent") {
        return null;
      }
      before = "";
      readBlock(block);
    }
  }
  return work.status === "spent" ? null : marks;
};
