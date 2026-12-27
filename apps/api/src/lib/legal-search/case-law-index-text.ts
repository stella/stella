import {
  fulltextBlocksBelow,
  visibleDecisionParts,
} from "@stll/legal-ast/case-law-reader";
import { isCaseNumberLine } from "@stll/legal-ast/case-number-line";
import {
  type Block,
  hasUsableAst,
  isApparatusRole,
} from "@stll/legal-ast/document-ast";

import { corpusBlockTextProjection } from "@/api/lib/case-law/corpus-plain-text";
import { chunkDocument } from "@/api/lib/corpus-index/chunking";
import type { CorpusDocumentPayload } from "@/api/lib/corpus-index/core";

export const caseLawIndexText = ({
  ast: raw,
  text: fallbackText,
}: CorpusDocumentPayload) => {
  const ast = hasUsableAst(raw) ? raw : null;
  const editions: string[][] = [];
  const apparatus: Block[] = [];
  const byAnchor = new Map<string, string>();
  const chunks = chunkDocument({ ast, fallbackText }, (blocks) => {
    const project = corpusBlockTextProjection(blocks, "index");
    const edition: string[] = [];
    editions.push(edition);
    return (block) => {
      const text = project(block);
      edition.push(text);
      byAnchor.set(block.anchorId, text);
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
  } else {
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
    byAnchor,
    publisherAst: ast && { ...ast, blocks: apparatus },
    editionTexts: () => editions.map((texts) => texts.join("\n\n")),
  };
};
