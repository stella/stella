// parser-output-unchanged: pass the lines kept out of the text only to the retention observer.
// parser-output-unchanged: the deferred parser is shared with stored-object replay without changing its output.
import { Result } from "better-result";

import { segmentDecision } from "@stll/case-law-parsers/segment-decision";
import {
  parseSkDecisionPdf,
  type SkOmittedLines,
} from "@stll/case-law-parsers/sk-courts";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { EmptyAst } from "@stll/legal-ast/document-types";

import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import type { StoredCorpusValidationError } from "@/api/lib/errors/tagged-errors";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import type { PendingDocument } from "@/api/lib/legal-search/sk-document-backfill";

export type BackfilledDocument = {
  fulltext: string;
  documentAst: DocumentAst | EmptyAst;
  sections: ReturnType<typeof segmentDecision>;
};

/**
 * Parse one decision's PDF into the same shape ingestion would have
 * produced. Runs the bytes through `sanitizeResult` so a backfilled
 * row is byte-for-byte what the pipeline would have written, rather
 * than a second normalization that drifts from it.
 */
export const parsePendingDocument = async (
  pending: Pick<
    PendingDocument,
    "caseNumber" | "ecli" | "court" | "decisionDate" | "decisionType"
  >,
  pdfBytes: Uint8Array,
  onOmittedLines?: (omitted: SkOmittedLines) => void,
): Promise<
  Result<BackfilledDocument | undefined, StoredCorpusValidationError>
> => {
  const parsed = await parseSkDecisionPdf({
    pdfBytes,
    ...(onOmittedLines === undefined ? {} : { onOmittedLines }),
    caseNumber: pending.caseNumber,
    ecli: pending.ecli ?? undefined,
    court: pending.court,
    decisionDate: pending.decisionDate ?? undefined,
    decisionType: pending.decisionType ?? undefined,
  });

  if (parsed.documentAst.blocks.length === 0 || parsed.fulltext === "") {
    return Result.ok(undefined);
  }

  const sanitized = sanitizeResult({
    caseNumber: pending.caseNumber,
    court: pending.court,
    country: "SVK",
    language: "sk",
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: "",
    fulltext: parsed.fulltext,
    documentAst: parsed.documentAst,
  });

  if (sanitized.isErr()) {
    return sanitized;
  }
  const fulltext = sanitized.value.fulltext ?? "";
  // Text remains readable even when the reader rejects its structure.
  if (fulltext === "") {
    return Result.ok(undefined);
  }

  return Result.ok({
    fulltext,
    documentAst: sanitized.value.documentAst,
    sections: segmentDecision(fulltext),
  });
};
