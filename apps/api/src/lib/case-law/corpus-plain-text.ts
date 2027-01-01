import { inDocumentTarget } from "@stll/case-law-parsers/note-call-links";
import {
  hasInlineChildren,
  type Inline,
  plainTextOf,
  projectBlockText,
  type ScriptTextBlock,
} from "@stll/legal-ast/document-ast";

/** Some corpus readers have only the plain text and the printed labels. */
export type CorpusPlainTextBlock = ScriptTextBlock & {
  anchorId?: string | undefined;
  note?: { label: string } | undefined;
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
  projection: "read" | "law" = "read",
): string => {
  if (
    projection === "read" &&
    !blocks.some((block) => block.note !== undefined)
  ) {
    return fulltext;
  }
  const project = corpusBlockTextProjection(blocks, projection);
  const pieces: string[] = [];
  let scanned = 0;
  let written = 0;
  for (const block of blocks) {
    if (block.plainText === "") {
      continue;
    }
    const projected = project(block);
    if (projection === "read" && projected === block.plainText) {
      continue;
    }
    let needle = block.plainText;
    let start = fulltext.indexOf(needle, scanned);
    if (start === -1 && (projection === "law" || block.inlines !== undefined)) {
      const raw = projectBlockText(block, "rendered");
      if (raw !== "" && raw !== needle) {
        needle = raw;
        start = fulltext.indexOf(needle, scanned);
      }
    }
    if (start === -1) {
      continue;
    }
    scanned = start + needle.length;
    if (projected === needle) {
      continue;
    }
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
  purpose: "read" | "index" | "law" = "read",
): ((block: CorpusPlainTextBlock) => string) => {
  const noteLabels = new Map(
    blocks.flatMap(({ anchorId, note }) =>
      anchorId === undefined || note === undefined
        ? []
        : [[anchorId, noteLabelKey(note.label)] as const],
    ),
  );
  const transform = noteLabels.size
    ? (nodes: readonly Inline[]) => noteCallsAsText(nodes, noteLabels)
    : undefined;
  return (block) => projectBlockText(block, purpose, transform);
};
