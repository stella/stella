import {
  extractCitations,
  normalizeDecisionIdentifierValueIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import type { LibraryCaseLawCitationExtractor } from "@/api/lib/library/extract-citations";

/** How every import of a book reads the decisions its text cites. */
export const libraryCaseLawExtractor: LibraryCaseLawCitationExtractor = {
  extractCitations,
  normalizeDecisionIdentifierValueIn,
};
