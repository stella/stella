import { readDecisionTextMetadata } from "@stll/case-law-ingestion-core/decision-text";
import { decisionBodyTextPieces } from "@stll/decision-reader/reader-text-pieces.logic";
import { hasReadableAst } from "@stll/legal-ast/document-ast";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import type { ReaderTextPiece } from "@stll/legal-ast/reader-text-quote";

import { resolveDecisionBodyPayload } from "@/api/lib/case-law/decision-body-payload";
import { readerTextFields } from "@/api/lib/case-law/reader-text-fields";

type DecisionAnnotationTextPieces =
  | {
      type: "pieces";
      pieces: readonly ReaderTextPiece[];
      /** The document's own blocks; plain text and fields hold no script. */
      blocks: readonly Block[];
    }
  | { type: "unreadable" };

/**
 * The runs of text the decision reader draws marks in, selected by the read
 * route's own function. "Unreadable" wherever this read does not hold the text
 * the reader shows: a judgment taken from a collection, or one that neither
 * the document nor its plain text gives. A mark there is unknown, never
 * orphaned, and never matched against the lines that are left.
 */
export const decisionAnnotationTextPieces = async ({
  ast,
  bodyOwner,
  metadata,
  readFulltext,
}: {
  ast: DocumentAst | null;
  /** Whose document the read route shows the judgment from. */
  bodyOwner: "collection" | "host";
  metadata: Record<string, unknown> | null;
  readFulltext: () => Promise<string | null>;
}): Promise<DecisionAnnotationTextPieces> => {
  if (bodyOwner === "collection") {
    return { type: "unreadable" };
  }
  const { projection } = await resolveDecisionBodyPayload({
    ast: hasReadableAst(ast) ? ast : null,
    readFulltext: async () => ({
      payload: await readFulltext(),
      unavailable: false,
    }),
    textFields: readerTextFields(readDecisionTextMetadata(metadata).textFields),
  });
  return projection.content.type === "absent"
    ? { type: "unreadable" }
    : {
        type: "pieces",
        pieces: decisionBodyTextPieces(projection),
        blocks: projection.visibleBlocks,
      };
};
