import { Result } from "better-result";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { segmentDecision } from "@stll/case-law-parsers/segment-decision";
import type { DecisionSection } from "@stll/legal-ast/document-types";

import {
  STORED_CORPUS_VALIDATION_CODE,
  StoredCorpusValidationError,
} from "@/api/lib/errors/tagged-errors";
import { prepareCorpusAst } from "@/api/lib/legal-search/corpus-ast";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";
import { decisionBodyState } from "@/api/lib/legal-search/decision-body-state";

export const decisionSections = (
  result: Pick<IngestionResult, "sections" | "fulltext">,
): DecisionSection[] =>
  result.sections ?? (result.fulltext ? segmentDecision(result.fulltext) : []);

/**
 * The canonical payload a result stores, in the shape the content hash is
 * taken over. Exported so a caller comparing a re-parse against what is
 * already stored asks the same question the corpus write does.
 */
export const caseLawCanonicalPayload = (
  result: Pick<
    IngestionResult,
    "sections" | "fulltext" | "documentAst" | "parserVersion"
  >,
): Result<CorpusPayload, StoredCorpusValidationError> => {
  const sections = decisionSections(result);
  const prepared = prepareCorpusAst({
    ast: result.documentAst,
    fallbackText: result.fulltext,
    parserVersion: result.parserVersion,
  });
  if (prepared.isErr()) {
    return prepared;
  }
  const payload = {
    ast: prepared.value.ast,
    sections: sections.length > 0 ? sections : null,
    text: result.fulltext?.trim() ? result.fulltext : null,
  };
  const body = decisionBodyState(payload);
  if (body.type === "present") {
    return Result.ok(payload);
  }
  if (body.reason === "empty") {
    return Result.ok({
      text: null,
      sections: null,
      ast:
        payload.ast !== null &&
        "blocks" in payload.ast &&
        payload.ast.blocks.length > 0
          ? null
          : payload.ast,
    });
  }
  return Result.err(
    new StoredCorpusValidationError({
      message: "Publisher response contains no decision body",
      code: STORED_CORPUS_VALIDATION_CODE,
      paths: [`body.${body.reason}`],
    }),
  );
};
