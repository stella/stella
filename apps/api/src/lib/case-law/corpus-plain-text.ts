import { panic } from "better-result";

import { inDocumentTarget } from "@stll/case-law-parsers/note-call-links";
import {
  hasInlineChildren,
  type Inline,
  plainTextOf,
  projectPlainText,
} from "@stll/legal-ast/document-ast";

type InlineText = {
  plainText: string;
  inlines?: readonly Inline[] | undefined;
};

/** Some corpus readers have only the plain text and the printed labels. */
export type CorpusPlainTextBlock = InlineText & {
  anchorId?: string | undefined;
  note?: { label: string } | undefined;
  rows?: readonly (readonly InlineText[])[] | undefined;
};

const noteLabelKey = (label: string): string =>
  label
    .trim()
    .replaceAll(/^(?:\[|\()|(?:\]|\)|\.)$/gu, "")
    .trim();

/** The AST represents a note call as a link to a typed note block. */
const noteCallsAsText = (
  inlines: readonly Inline[],
  noteLabels: ReadonlyMap<string, string>,
): Inline[] | undefined => {
  let result: Inline[] | undefined;
  for (const [index, node] of inlines.entries()) {
    let projected = node;
    const target =
      node.type === "link" ? inDocumentTarget(node.href) : undefined;
    const noteLabel = target === undefined ? undefined : noteLabels.get(target);
    if (node.type === "link" && noteLabel !== undefined) {
      const source = plainTextOf(node.children);
      const label = source.trim();
      if (label !== "" && noteLabelKey(label) === noteLabel) {
        projected = {
          type: "text",
          text: /^\[.+\]$/u.test(label)
            ? source
            : source.replace(label, () => `[${label}]`),
        };
      }
    } else if (hasInlineChildren(node)) {
      const children = noteCallsAsText(node.children, noteLabels);
      if (children !== undefined) {
        projected = { ...node, children };
      }
    }

    if (projected !== node) {
      result ??= inlines.slice(0, index);
    }
    result?.push(projected);
  }
  return result;
};

/** Preserve the publisher's full text around blocks that carry note calls. */
export const projectCorpusFulltext = (
  blocks: readonly CorpusPlainTextBlock[],
  fulltext: string,
): string => {
  if (!blocks.some((block) => block.note !== undefined)) {
    return fulltext;
  }
  const project = corpusBlockTextProjection(blocks);
  const pieces: string[] = [];
  let scanned = 0;
  let written = 0;
  for (const block of blocks) {
    if (block.plainText === "") {
      continue;
    }
    const projected = project(block);
    if (projected === block.plainText) {
      continue;
    }
    let needle = block.plainText;
    let start = fulltext.indexOf(needle, scanned);
    if (start === -1 && block.inlines !== undefined) {
      const raw = plainTextOf(block.inlines).trim();
      if (raw !== "" && raw !== needle) {
        needle = raw;
        start = fulltext.indexOf(needle, scanned);
      }
    }
    if (start === -1) {
      continue;
    }
    scanned = start + needle.length;
    pieces.push(fulltext.slice(written, start), projected);
    written = scanned;
  }
  return pieces.length === 0
    ? fulltext
    : pieces.join("") + fulltext.slice(written);
};

/** The only stored words admitted to a search projection. */
type StoredIndexSource =
  // Images, flat tables and legacy runs have no inline representation.
  | { reason: "no-inlines"; block: InlineText }
  // An absent or structurally unusable AST leaves the publisher text alone.
  | { reason: "no-ast"; ast: null; text: string };

export const storedIndexText = (source: StoredIndexSource): string => {
  switch (source.reason) {
    case "no-inlines":
      if (source.block.inlines?.length) {
        return panic("Index text requires inline projection");
      }
      return source.block.plainText;
    case "no-ast":
      return source.text;
    default:
      source satisfies never;
      return panic("Unhandled index text source");
  }
};

/** One plain-text projection for corpus readers and passage indexing. */
export const corpusBlockTextProjection = (
  blocks: readonly CorpusPlainTextBlock[],
  purpose: "read" | "index" = "read",
): ((block: CorpusPlainTextBlock) => string) => {
  const noteLabels = new Map(
    blocks.flatMap(({ anchorId, note }) =>
      anchorId === undefined || note === undefined
        ? []
        : [[anchorId, noteLabelKey(note.label)] as const],
    ),
  );
  const inlineText = (block: InlineText): string => {
    const { inlines } = block;
    const projected =
      inlines === undefined || !noteLabels.size
        ? undefined
        : noteCallsAsText(inlines, noteLabels);
    if (projected !== undefined) {
      return projectPlainText(projected);
    }
    if (purpose === "read") {
      return block.plainText;
    }
    return inlines?.length
      ? projectPlainText(inlines)
      : storedIndexText({ reason: "no-inlines", block });
  };
  return (block) => {
    if (purpose === "read" && noteLabels.size === 0) {
      return block.plainText;
    }
    if (!block.rows?.length) {
      return inlineText(block);
    }
    let changed = purpose === "index";
    const rows: string[][] = [];
    for (const row of block.rows) {
      const cells: string[] = [];
      for (const cell of row) {
        const text = inlineText(cell);
        if (!changed && text !== cell.plainText) {
          changed = true;
        }
        cells.push(text);
      }
      rows.push(cells);
    }
    return changed
      ? rows.map((row) => row.join("\t")).join("\n")
      : block.plainText;
  };
};
