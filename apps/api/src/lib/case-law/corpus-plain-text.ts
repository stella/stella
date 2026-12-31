import { inDocumentTarget } from "@stll/case-law-parsers/note-call-links";
import {
  hasInlineChildren,
  type Inline,
  NALUS_SPACING,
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

/** One plain-text projection for corpus readers and passage indexing. */
export const corpusBlockTextProjection = (
  blocks: readonly CorpusPlainTextBlock[],
  purpose: "read" | "index" = "read",
  reading?: typeof NALUS_SPACING.reading,
): ((block: CorpusPlainTextBlock) => string) => {
  const noteLabels = new Map(
    blocks.flatMap(({ anchorId, note }) =>
      anchorId === undefined || note === undefined
        ? []
        : [[anchorId, noteLabelKey(note.label)] as const],
    ),
  );
  const inlineText = ({ inlines, plainText }: InlineText): string => {
    if (inlines === undefined) {
      return plainText;
    }
    const projected = noteLabels.size
      ? noteCallsAsText(inlines, noteLabels)
      : undefined;
    if (purpose === "index") {
      return projectPlainText(projected ?? inlines, reading);
    }
    if (projected === undefined) {
      return plainText;
    }
    // A note adds brackets, but cannot change the spacing already served.
    const storedReading =
      projectPlainText(inlines, NALUS_SPACING.reading) === plainText
        ? NALUS_SPACING.reading
        : undefined;
    return projectPlainText(projected, storedReading);
  };
  return (block) => {
    if (purpose === "read" && noteLabels.size === 0) {
      return block.plainText;
    }
    if (block.rows === undefined || block.rows.length === 0) {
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
