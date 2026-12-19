/**
 * The structure one column of an opinion prints, as a list in reading order:
 * its opinions, notes and their calls, page numbers, headings, set-apart
 * paragraphs, tables and images. Headings and cells are named by their words,
 * notes and pages by their labels.
 *
 * Only what is printed is named. How the parse proved it, and the identifiers
 * each conversion makes up, differ between columns that read the same.
 */
import { panic } from "better-result";

import {
  type Block,
  type Inline,
  type ParagraphRole,
  plainTextOf,
} from "@stll/legal-ast/document-ast";

import type { ParsedOpinionText } from "./outcome";
import { comparableText } from "./text-coverage";

/** Roles of running text. Any other role sets its paragraph apart. */
const RUNNING_TEXT_ROLES: ReadonlySet<ParagraphRole> = new Set([
  "argumentation",
  "dissent",
  "unknown",
]);

const wordsOf = (text: string): string => comparableText(text).tokens.join(" ");

export const printedStructure = ({
  units,
}: ParsedOpinionText): readonly string[] => {
  const marks: string[] = [];
  const mark = (...parts: readonly unknown[]) => {
    marks.push(JSON.stringify(parts));
  };
  const readInlines = (inlines: readonly Inline[]) => {
    for (const inline of inlines) {
      switch (inline.type) {
        case "text":
        case "line-break":
          break;
        case "page-anchor":
          mark("page", inline.label);
          break;
        case "link":
          mark("link", wordsOf(plainTextOf(inline.children)));
          readInlines(inline.children);
          break;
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
  for (const { blocks, kind, position } of units) {
    mark("unit", kind, position);
    for (const block of blocks) {
      readBlock(block);
    }
  }
  return marks;
};
