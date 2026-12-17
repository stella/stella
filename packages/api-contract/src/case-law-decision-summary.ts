import type { CourtTierLabel } from "./case-law-court-tiers";
import type { DecisionHeadnotePreview } from "./case-law-text-field";
import type { SafeId } from "./safe-id";

/** In place of a citation count while a decision's citations are uncounted. */
export const CITATIONS_NOT_COUNTED = "not_counted";

/**
 * The one citation count a decision has, wherever it is shown: the stored
 * one, or that none is stored yet.
 */
export type StoredCitationCount = number | typeof CITATIONS_NOT_COUNTED;

/** Stored facts used by compact decision previews; no document body is read. */
export type CaseLawDecisionSummary = {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  court: string;
  courtAbbreviation: string | null;
  courtTier: CourtTierLabel;
  decisionDate: string | null;
  decisionType: string | null;
  headnote: DecisionHeadnotePreview;
  citationCount: StoredCitationCount;
  publication: string | null;
};
