import { getColumns } from "drizzle-orm";

import { isOwnKey } from "@stll/api-contract/own-key";

import { caseLawDecisions } from "@/api/db/schema";
import type {
  caseLawCitations,
  caseLawDecisionReviews,
  caseLawDecisionSupplements,
} from "@/api/db/schema";
import type { SavedSatellite } from "@/api/lib/case-law/saved-decision-state";

type Ownership = "content" | "follows" | "kept";
type Satellite =
  | SavedSatellite
  | typeof caseLawCitations._.name
  | typeof caseLawDecisionReviews._.name
  | typeof caseLawDecisionSupplements._.name;
export const rereadPolicy = {
  id: { mode: "kept" },
  sourceId: { mode: "kept" },
  caseNumber: { mode: "content" },
  caseNumberType: { mode: "content" },
  citationKey: { mode: "follows" },
  docketFamilyKey: { mode: "follows" },
  slug: { mode: "kept" },
  ecli: { mode: "content" },
  court: { mode: "content" },
  courtId: { mode: "follows" },
  country: { mode: "content" },
  language: { mode: "content" },
  languageGroupKey: { mode: "follows" },
  decisionDate: { mode: "content" },
  decisionType: { mode: "content" },
  extractionWarnings: { mode: "follows" },
  fulltext: { mode: "follows" },
  textlessDetailRecheckedAt: {
    mode: "kept",
    reason: "Detail retry watermark.",
  },
  sections: { mode: "follows" },
  documentAst: { mode: "follows" },
  analysis: { mode: "follows" },
  parserVersion: { mode: "follows" },
  sharedTextRuleEpoch: { mode: "follows" },
  sharedTextRuleVersions: { mode: "follows" },
  sharedTextRuleEvidence: { mode: "follows" },
  reviewExtractionVersion: { mode: "follows" },
  citationExtractionVersion: { mode: "follows" },
  sourceRaw: { mode: "follows" },
  sourceRawS3Key: { mode: "follows" },
  sourceRawContentType: { mode: "follows" },
  sourceRawPartPresence: { mode: "follows" },
  sourceUrl: { mode: "kept" },
  documentUrl: { mode: "kept" },
  sourceDocumentId: { mode: "follows" },
  fallbackIdentityKey: { mode: "follows" },
  fallbackCohortKey: { mode: "follows" },
  fallbackPublicationHash: { mode: "follows" },
  fallbackContentHash: { mode: "follows" },
  fallbackDocumentHash: { mode: "follows" },
  sheetNumber: { mode: "content" },
  documentFetchRequestedAt: { mode: "kept", reason: "Fetch queue request." },
  documentFetchAttemptedAt: { mode: "kept", reason: "Fetch retry watermark." },
  documentFetchAttempts: { mode: "kept", reason: "Fetch retry budget." },
  metadata: { mode: "content" },
  sourceHash: { mode: "content" },
  sourceHashVersion: { mode: "follows" },
  parsedSourceHash: { mode: "follows" },
  parsedSourceHashVersion: { mode: "follows" },
  parsedSourceRawS3Key: { mode: "follows" },
  parsedInputState: {
    mode: "kept",
    reason: "Trigger derives state from the written parse proof.",
  },
  listingOnly: { mode: "kept" },
  sourceObservedAt: { mode: "kept", reason: "Last source sync." },
  sourceObservationOrder: {
    mode: "kept",
    reason: "Reread and restore allocate a fresh observation fence.",
  },
  sourceObservationHash: { mode: "kept" },
  redactedAt: { mode: "kept" },
  textWithdrawnAt: { mode: "kept" },
  retiredAt: { mode: "kept" },
  published: { mode: "kept" },
  sourceRedistribution: { mode: "kept" },
  corpusMirrorStatus: { mode: "kept" },
  citationAuthority: { mode: "kept", reason: "Ranking sweep." },
  citationCount: { mode: "kept", reason: "Graph aggregate." },
  citationAuthorityComputedAt: {
    mode: "kept",
    reason: "Legacy ranking sweep clock.",
  },
  textS3Key: { mode: "follows" },
  normalizedS3Key: { mode: "follows" },
  astS3Key: { mode: "follows" },
  contentHash: { mode: "content" },
  fulltextBytes: { mode: "follows" },
  indexedHash: { mode: "kept", reason: "Retired index acknowledgement." },
  indexedGeneration: { mode: "kept", reason: "Retired index generation." },
  indexedAt: { mode: "kept", reason: "Retired index clock." },
  projectionEpoch: {
    mode: "kept",
    reason: "Projection owner advances this fence.",
  },
  createdAt: { mode: "kept" },
  updatedAt: {
    mode: "kept",
    reason: "The settled writer stamps modifications.",
  },
  contentChangedAt: { mode: "kept", reason: "Content trigger stamps changes." },
  nssReporterNumber: { mode: "follows" },
  nssReporterYear: { mode: "follows" },
  nssReporterIssue: { mode: "follows" },
  nssKeywordSearchCode: { mode: "follows" },
  nssRegistryCaseNumber: { mode: "follows" },
  nssRegistryReferral: { mode: "follows" },
  nssRegistryReferralDate: { mode: "follows" },
  nssRegistryAgainstCases: { mode: "follows" },
  nssRegistryStatus: { mode: "follows" },
  nssRegistryAnnotation: { mode: "follows" },
  identifiers: { mode: "follows" },
  judges: { mode: "follows" },
  redirects: { mode: "follows" },
  case_law_citations: { mode: "follows" },
  case_law_decision_reviews: { mode: "follows" },
  case_law_decision_supplements: { mode: "follows" },
} as const satisfies Record<
  keyof typeof caseLawDecisions.$inferSelect | Satellite,
  { mode: Ownership; reason?: string }
>;

const columns = Object.entries(getColumns(caseLawDecisions));
export const restoredColumns = Object.fromEntries(
  columns.filter(
    ([key]) => isOwnKey(rereadPolicy, key) && rereadPolicy[key].mode !== "kept",
  ),
);
export const contentColumns = Object.fromEntries(
  columns.filter(
    ([key]) =>
      isOwnKey(rereadPolicy, key) && rereadPolicy[key].mode === "content",
  ),
);
