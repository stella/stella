import { panic } from "better-result";

import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/handlers/case-law/ingestion/citation-mode";

/**
 * The version of the derivation a decision's stored outgoing citations came
 * from: the extractor, the cited parts and the rule kinds the write plans in
 * `pipeline/citations.ts`. A write that rewrites the row's citations stamps
 * it, and a replay's input proof holds only at this version, so a row whose
 * citations an older derivation wrote is read and written again.
 *
 * `scripts/check-parser-versions.ts` owns the bump: a change in the
 * producer's import closure needs a higher version here, or a
 * `parser-output-unchanged: [case-law-citations] <reason>` marker.
 */
export const CASE_LAW_CITATION_EXTRACTION_VERSION = 3;

/**
 * Whether a write rewrites the row's citation graph from its document: one
 * that carries a document, outside the US reporter citations, which the
 * document's annotations hold instead.
 */
export const writeRewritesCitations = ({
  country,
  incomingCarriesDocument,
}: {
  country: string;
  incomingCarriesDocument: boolean;
}): boolean => {
  const mode = citationModeOf(country);
  switch (mode) {
    case CITATION_MODE.ANNOTATION_ONLY:
      return false;
    case CITATION_MODE.GRAPH:
      return incomingCarriesDocument;
    default:
      mode satisfies never;
      return panic("Unhandled citation mode");
  }
};

/** The version a write records: none when it leaves the graph as it is. */
export const citationExtractionVersionOf = (
  write: Parameters<typeof writeRewritesCitations>[0],
): number | null =>
  writeRewritesCitations(write) ? CASE_LAW_CITATION_EXTRACTION_VERSION : null;
