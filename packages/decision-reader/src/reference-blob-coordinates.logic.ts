import { Result } from "better-result";

import { CASE_LAW_NORMALIZER_REVISION } from "@stll/legal-ast/case-law-normalizer-revision";
import { parseCaseLawDecisionAst } from "@stll/legal-ast/case-law-reader";
import { captureReferenceCoordinateSnapshot } from "@stll/legal-atlas/reference-blob";
import type { ReferenceCoordinateSnapshot } from "@stll/legal-atlas/reference-blob";

import type { ReferenceReaderInput } from "./reference-blob-projection.logic";
import {
  admitReferenceReaderInput,
  projectReferenceReaderPieces,
  ReferenceCoordinateError,
} from "./reference-blob-projection.logic";

export { ReferenceCoordinateError } from "./reference-blob-projection.logic";

/**
 * Dark piece-local coordinates only; no whole-decision definitions/carry-over.
 * Producers MUST NOT use this for whole-decision extraction; a joined-body offset
 * map belongs to the NEXT PR.
 * Separators and reader chrome are excluded; production reader behavior is unchanged.
 */
export const REFERENCE_READER_COORDINATE_REVISION = 1;
const unavailable = (
  reason: ReferenceCoordinateError["reason"],
): Result<never, ReferenceCoordinateError> =>
  Result.err(
    new ReferenceCoordinateError({
      message: `Reference coordinates unavailable: ${reason}`,
      reason,
    }),
  );
export type ProjectDecisionReferenceCoordinatesOptions = {
  decision: ReferenceReaderInput;
  decisionDate: string | null;
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** Total reader boundary: no property access, destructuring or schema work precedes it. */
export const projectDecisionReferenceCoordinates = (
  input: unknown,
): Result<ReferenceCoordinateSnapshot, ReferenceCoordinateError> => {
  const attempted = Result.try({
    try: () => {
      if (!isRecord(input)) {
        return unavailable("invalid_fields");
      }
      const { decision, decisionDate } = input;
      const admitted = admitReferenceReaderInput(decision);
      if (admitted.isErr()) {
        return Result.err(admitted.error);
      }
      const reader = admitted.value;
      const projection = projectReferenceReaderPieces({
        caseNumberType: reader.caseNumberType,
        documentAst: parseCaseLawDecisionAst(reader.documentAst),
        fulltext: reader.fulltext,
        textFields: reader.textFields,
      });
      if (projection.isErr()) {
        return Result.err(projection.error);
      }
      const pieces = projection.value.map(({ field, anchorId, text }) => ({
        field,
        pieceId: anchorId,
        text,
      }));
      if (pieces.length === 0 || !pieces.some(({ text }) => text.length > 0)) {
        return unavailable("no_anchored_pieces");
      }
      const ids = new Set<string>();
      for (const piece of pieces) {
        if (ids.has(piece.pieceId)) {
          return unavailable("duplicate_piece");
        }
        ids.add(piece.pieceId);
      }
      const snapshot = captureReferenceCoordinateSnapshot({
        normalizerRevision: CASE_LAW_NORMALIZER_REVISION,
        displayRevision: REFERENCE_READER_COORDINATE_REVISION,
        context: { decisionDate, caseNumberType: reader.caseNumberType },
        pieces,
      });
      return snapshot.mapError(
        (cause) =>
          new ReferenceCoordinateError({
            message: "Reference coordinate context is invalid",
            reason: "invalid_fields",
            cause,
          }),
      );
    },
    catch: (cause) =>
      new ReferenceCoordinateError({
        message: "Reader coordinate projection failed",
        reason: "projection_failed",
        cause,
      }),
  });
  return attempted.isErr() ? Result.err(attempted.error) : attempted.value;
};
