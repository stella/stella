import { panic } from "better-result";

import {
  buildFulltextParagraphBlocks,
  readerAnchorPiecesOf,
  visibleDecisionBlocks,
} from "@stll/legal-ast/case-law-reader";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import { READER_TEXT_FIELDS } from "@stll/legal-ast/reader-text-fields";
import type { ReaderTextField } from "@stll/legal-ast/reader-text-fields";
import type { ReaderTextPiece } from "@stll/legal-ast/reader-text-quote";

import {
  decisionTopMatter,
  editorialSupplementBlocks,
  supplementBlockAnchorId,
} from "./reader-text-pieces.logic";
import type { ReaderTextDecision } from "./reader-text-pieces.logic";

export type ReferenceReaderPiece = ReaderTextPiece & {
  field: ReaderTextField;
  /** Original block id is runtime metadata, not a second stored coordinate id. */
  blockId?: string;
  sourceStart?: number;
  type: "heading" | "paragraph" | "table-cell";
};

const bodyPieces = (blocks: readonly Block[]): ReferenceReaderPiece[] => {
  const pieces: ReferenceReaderPiece[] = [];
  for (const block of blocks) {
    if (block.type === "image") {
      continue;
    }
    const type = block.type === "table" ? "table-cell" : block.type;
    for (const piece of readerAnchorPiecesOf(block)) {
      pieces.push({ ...piece, field: "body", blockId: block.id, type });
    }
  }
  return pieces;
};

const isSupplementField = (
  field: string,
): field is Exclude<ReaderTextField, "body"> =>
  READER_TEXT_FIELDS.some((value) => value !== "body" && value === field);

/**
 * Dark anchored-piece projection for reference-container APIs only. Existing
 * renderer and text-piece consumers retain their own unchanged entry points.
 * This piece-local input cannot carry whole-decision definitions or carry-over:
 * producers MUST NOT use it as whole-decision extraction. A joined body with a
 * reversible offset map belongs to a later change.
 */
export const projectReferenceReaderPieces = (
  decision: ReaderTextDecision,
): ReferenceReaderPiece[] => {
  const ast = parseDocumentAst(decision.documentAst);
  const visible = visibleDecisionBlocks(ast, decision.caseNumberType);
  const topMatter = decisionTopMatter({
    blocks: visible,
    textFields: decision.textFields,
  });
  const pieces: ReferenceReaderPiece[] = [];
  for (const source of [topMatter.legalSentence, topMatter.abstract]) {
    if (source === null) {
      continue;
    }
    if (source.type === "blocks") {
      pieces.push(...bodyPieces(source.blocks));
      continue;
    }
    const field = source.pieceId;
    if (!isSupplementField(field)) {
      return panic(`Unknown publisher supplement field: ${field}`);
    }
    for (const block of editorialSupplementBlocks(source.text)) {
      pieces.push({
        field,
        anchorId: supplementBlockAnchorId(field, block.start),
        sourceStart: block.start,
        type: block.type,
        text: block.text,
      });
    }
  }
  if (visible.length > 0) {
    pieces.push(
      ...bodyPieces(
        visible.filter((block) => !topMatter.liftedBlockIds.has(block.id)),
      ),
    );
  } else if (decision.fulltext) {
    pieces.push(...bodyPieces(buildFulltextParagraphBlocks(decision.fulltext)));
  }
  return pieces;
};
