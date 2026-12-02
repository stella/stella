import { Result, TaggedError } from "better-result";

import {
  DECISION_TEXT_FIELD_KEYS,
  TEXT_ABSENCE_REASONS,
} from "@stll/api-contract/case-law-text-field";
import { declareFingerprintFields } from "@stll/errors/fingerprint-fields";
import { CASE_LAW_NORMALIZER_REVISION } from "@stll/legal-ast/case-law-normalizer-revision";
import { parseCaseLawDecisionAst } from "@stll/legal-ast/case-law-reader";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import { captureReferenceCoordinateSnapshot } from "@stll/legal-atlas/reference-blob";
import type { ReferenceCoordinateSnapshot } from "@stll/legal-atlas/reference-blob";

import type { ReaderTextDecision } from "./reader-text-pieces.logic";
import { projectReferenceReaderPieces } from "./reference-blob-projection.logic";

/**
 * Dark piece-local coordinates only; no whole-decision definitions/carry-over.
 * Producers must await a joined-body offset map before whole-decision extraction.
 * Separators and reader chrome are excluded; production reader behavior is unchanged.
 */
export const REFERENCE_READER_COORDINATE_REVISION = 1;
export class ReferenceCoordinateError extends TaggedError(
  "ReferenceCoordinateError",
)<{
  message: string;
  cause?: unknown;
  reason:
    | "invalid_fields"
    | "no_anchored_pieces"
    | "duplicate_piece"
    | "projection_failed";
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}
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
  decision: ReaderTextDecision;
  decisionDate: string | null;
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isReaderInput = (value: unknown): value is ReaderTextDecision => {
  if (!isRecord(value) || !isRecord(value["textFields"])) {
    return false;
  }
  if (
    !DECISION_PRIMARY_REFERENCE_TYPES.some(
      (type) => type === value["caseNumberType"],
    ) ||
    (value["fulltext"] !== null && typeof value["fulltext"] !== "string") ||
    !("documentAst" in value)
  ) {
    return false;
  }
  for (const key of DECISION_TEXT_FIELD_KEYS) {
    const field = value["textFields"][key];
    if (!isRecord(field)) {
      return false;
    }
    if (field["type"] === "present") {
      if (typeof field["text"] !== "string") {
        return false;
      }
    } else if (
      field["type"] !== "absent" ||
      !TEXT_ABSENCE_REASONS.some((reason) => reason === field["reason"])
    ) {
      return false;
    }
  }
  return true;
};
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
      if (!isReaderInput(decision)) {
        return unavailable("invalid_fields");
      }
      const projection = projectReferenceReaderPieces({
        ...decision,
        documentAst: parseCaseLawDecisionAst(decision.documentAst),
      });
      const pieces = projection.map(({ field, anchorId, text }) => ({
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
        context: { decisionDate, caseNumberType: decision.caseNumberType },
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
