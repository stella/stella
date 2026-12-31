// parser-output-unchanged: the extractor subject is typed by the sources declared to read a leading marker; the extractor and its output are unchanged.
/**
 * The parsers' last step: the court's paragraph numbers moved into structure
 * by `extractCourtParagraphNumbers`, with local irregularities reported for
 * an operator to sweep.
 */

import { extractCourtParagraphNumbers } from "@stll/legal-ast/court-paragraph-numbers";
import { type Block, NALUS_SPACING } from "@stll/legal-ast/document-ast";

// parser-output-unchanged: delegates logging through the host-registered parser logger sink.
import { getParserLogger } from "./parser-logger";
import type { ValidationSubject } from "./validate-ast";

/**
 * Report source-label anomalies without discarding the surrounding labels.
 */
const PARAGRAPH_NUMBERING_EVIDENCE =
  "case_law.ingestion.paragraph_numbering_evidence";

/**
 * The sources whose declared reader of the court's paragraph numbers is the
 * leading marker (`COURT_PARAGRAPH_NUMBERING_CONVENTIONS` in the API's
 * processed-field inventory, whose conformance test holds the two equal).
 */
export type LeadingMarkerParser =
  | "cz-regional"
  | "cz-ns"
  | "cz-nss"
  | "cz-us"
  | "cz-uohs"
  | "cz-isir"
  | "cz-ns-sbirka"
  | "sk-courts"
  | "sk-us"
  | "pl-courts"
  | "pl-ncourt"
  | "pl-uokik";

/**
 * The parser's subject, named by a source whose declared reader is the
 * leading marker: a parser of a source declared otherwise cannot call this
 * without changing its declaration, and the conformance suite holds the
 * declaration to its recordings.
 */
type LeadingMarkerSubject = Omit<ValidationSubject, "parser"> & {
  readonly parser: LeadingMarkerParser;
};

export const courtParagraphNumbers = (
  blocks: readonly Block[],
  subject: LeadingMarkerSubject,
): Block[] => {
  const numbering = extractCourtParagraphNumbers(
    blocks,
    subject.parser === "cz-us" ? NALUS_SPACING.reading : undefined,
  );
  if (numbering.type === "numbered" && numbering.evidence.length > 0) {
    getParserLogger()?.warn(PARAGRAPH_NUMBERING_EVIDENCE, {
      parser: subject.parser,
      caseNumber: subject.caseNumber,
      ...(subject.url === undefined ? {} : { url: subject.url }),
      evidence: numbering.evidence,
    });
  }
  return numbering.blocks;
};
