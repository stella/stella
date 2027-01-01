import {
  createReaderSearchIndex,
  searchReaderIndex,
} from "@stll/decision-reader/reader-search";
import type { ReaderMarkRange } from "@stll/decision-reader/reader-search";
import type { Block } from "@stll/legal-ast/document-ast";
import { buildDocumentAstSearchPieces } from "@stll/legal-ast/document-search-pieces";

/** The marks of a find in one section, by the piece each falls in. */
export const buildShardMatchRanges = (
  blocks: readonly Block[],
  query: string,
): {
  rangesByPieceId: Record<string, ReaderMarkRange[]>;
  totalMatches: number;
} => {
  const trimmed = query.trim();
  if (trimmed.length === 0 || blocks.length === 0) {
    return { rangesByPieceId: {}, totalMatches: 0 };
  }
  // A library block's id is its anchor, so these are the ids its page draws.
  const index = createReaderSearchIndex(buildDocumentAstSearchPieces(blocks));
  const { rangesByPieceId, matchCount } = searchReaderIndex(index, trimmed);
  return { rangesByPieceId, totalMatches: matchCount };
};
