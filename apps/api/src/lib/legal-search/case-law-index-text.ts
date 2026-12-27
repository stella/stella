import { panic } from "better-result";

import {
  type Block,
  documentParts,
  hasUsableAst,
} from "@stll/legal-ast/document-ast";

import {
  corpusBlockTextProjection,
  storedIndexText,
} from "@/api/lib/case-law/corpus-plain-text";
import { chunkDocument } from "@/api/lib/corpus-index/chunking";
import type { CorpusDocumentPayload } from "@/api/lib/corpus-index/core";

/** Keep chunk boundaries on the reader's stored lengths. Only the words change. */
export const caseLawIndexText = (payload: CorpusDocumentPayload) => {
  const ast = hasUsableAst(payload.ast) ? payload.ast : null;
  const projected = new Map<Block, string>();
  const fallbackText =
    ast === null
      ? storedIndexText({ reason: "no-ast", ast, text: payload.text })
      : "";
  const chunks = chunkDocument({ ast, fallbackText }, (blocks) => {
    const project = corpusBlockTextProjection(blocks, "index");
    return (block) => {
      const text = project(block);
      projected.set(block, text);
      return text;
    };
  });
  const textOf = (block: Block) =>
    projected.get(block) ?? panic("Unprojected case-law block");
  return {
    chunks,
    publisherAst:
      ast === null
        ? null
        : {
            ...ast,
            blocks: ast.blocks.map((block) =>
              block.type === "paragraph"
                ? { ...block, plainText: textOf(block) }
                : block,
            ),
          },
    editionTexts: () => {
      if (ast === null) {
        return [fallbackText];
      }
      const { primary, editions } = documentParts(ast);
      return [primary, ...editions.map(({ blocks }) => blocks)].map((blocks) =>
        blocks.map(textOf).join("\n\n"),
      );
    },
  };
};
