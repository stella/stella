import {
  fulltextBlocksBelow,
  visibleDecisionParts,
} from "@stll/legal-ast/case-law-reader";
import { isCaseNumberLine } from "@stll/legal-ast/case-number-line";
import {
  type Block,
  documentSpacingReading,
  hasReadableAst,
  isApparatusRole,
} from "@stll/legal-ast/document-ast";

import { corpusBlockTextProjection } from "@/api/lib/case-law/corpus-plain-text";
import {
  caseLawIndexedPassageText,
  chunkDocument,
  type CorpusChunk,
} from "@/api/lib/corpus-index/chunking";
import type { CorpusDocumentPayload } from "@/api/lib/corpus-index/core";

export const caseLawIndexText = (
  { ast: raw, text: fallbackText }: CorpusDocumentPayload,
  byAnchor?: Map<string, string>,
) => {
  const ast = hasReadableAst(raw) ? raw : null;
  const editions: string[][] = [];
  const apparatus: Block[] = [];
  let hasStoredText = false;
  const chunks = chunkDocument({ ast, fallbackText }, (blocks) => {
    const project = corpusBlockTextProjection(
      blocks,
      "index",
      ast === null ? undefined : documentSpacingReading(ast),
    );
    const edition: string[] = [];
    editions.push(edition);
    return (block) => {
      const text = project(block);
      // Inline projection already normalizes numeric indices. Images and
      // tables without cells can still contribute stored text.
      if (
        block.type === "image" ||
        (block.type === "table" && block.rows.length === 0)
      ) {
        hasStoredText = true;
      }
      edition.push(text);
      byAnchor?.set(block.anchorId, text);
      if (
        blocks === ast?.blocks &&
        block.type === "paragraph" &&
        isApparatusRole(block.role)
      ) {
        apparatus.push({ ...block, plainText: text });
      }
      return text;
    };
  });
  if (chunks.every(({ anchorId }) => anchorId === null)) {
    editions.splice(0, editions.length, [fallbackText]);
  } else if (ast?.blocks.every(isCaseNumberLine)) {
    const { visibleBlocks } = visibleDecisionParts(ast);
    if (visibleBlocks.every(isCaseNumberLine)) {
      const below = fulltextBlocksBelow(visibleBlocks, fallbackText)
        .map(({ plainText }) => plainText)
        .join("\n\n");
      if (below.trim()) {
        editions.push([below]);
        for (const chunk of chunkDocument({ ast: null, fallbackText: below })) {
          chunks.push({ ...chunk, seq: chunks.length });
        }
      }
    }
  }
  return {
    chunks,
    ast,
    indexedText: ({ text, anchorId }: CorpusChunk) =>
      anchorId === null || hasStoredText
        ? caseLawIndexedPassageText(text)
        : text,
    publisherAst: ast && { ...ast, blocks: apparatus },
    editionTexts: () => editions.map((texts) => texts.join("\n\n")),
  };
};
