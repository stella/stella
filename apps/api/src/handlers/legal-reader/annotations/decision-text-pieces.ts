import { readDecisionTextMetadata } from "@stll/case-law-ingestion-core/decision-text";
import { decisionReaderTextPieces } from "@stll/decision-reader/reader-text-pieces.logic";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { ReaderTextPiece } from "@stll/legal-ast/reader-text-quote";

import { readerTextFields } from "@/api/lib/case-law/reader-text-fields";

/**
 * The runs of text the decision reader draws marks in, built from the same
 * inputs the read route hands that reader: the publisher text fields as it
 * projects them, the document's AST, and the plain text where the AST has
 * nothing to show. The reader's own projection builds the runs, so a mark
 * the reader draws is one an agent's listing places, and a mark the reader
 * cannot draw is one the listing reports as orphaned.
 */
export const decisionAnnotationTextPieces = ({
  ast,
  fulltext,
  metadata,
}: {
  ast: DocumentAst | null;
  fulltext: string | null;
  metadata: Record<string, unknown> | null;
}): ReaderTextPiece[] =>
  decisionReaderTextPieces({
    documentAst: ast,
    fulltext,
    textFields: readerTextFields(readDecisionTextMetadata(metadata).textFields),
  });
