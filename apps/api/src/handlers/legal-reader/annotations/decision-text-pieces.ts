import { readDecisionTextMetadata } from "@stll/case-law-ingestion-core/decision-text";
import { decisionBodyTextPieces } from "@stll/decision-reader/reader-text-pieces.logic";
import { hasUsableAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { ReaderTextPiece } from "@stll/legal-ast/reader-text-quote";

import { resolveDecisionBodyPayload } from "@/api/lib/case-law/decision-body-payload";
import { readerTextFields } from "@/api/lib/case-law/reader-text-fields";

type DecisionAnnotationTextPieces =
  | { type: "pieces"; pieces: readonly ReaderTextPiece[] }
  | { type: "unreadable" };

/**
 * The runs of text the decision reader draws marks in. The read route's own
 * function selects the body, so the plain text is read here exactly where it
 * joins the reader's text: a mark the reader draws is one an agent's listing
 * places, and a mark the reader cannot draw is one the listing reports as
 * orphaned.
 */
export const decisionAnnotationTextPieces = async ({
  ast,
  metadata,
  readFulltext,
}: {
  ast: DocumentAst | null;
  metadata: Record<string, unknown> | null;
  readFulltext: () => Promise<string | null>;
}): Promise<DecisionAnnotationTextPieces> => {
  const body = await resolveDecisionBodyPayload({
    ast: hasUsableAst(ast) ? ast : null,
    readFulltext: async () => ({
      payload: await readFulltext(),
      unavailable: false,
    }),
    textFields: readerTextFields(readDecisionTextMetadata(metadata).textFields),
  });
  return body.ast === null && body.fulltext === null
    ? { type: "unreadable" }
    : { type: "pieces", pieces: decisionBodyTextPieces(body.projection) };
};
