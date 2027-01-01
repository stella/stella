import { DECISION_BODY_TEXT_SOURCE } from "@stll/api-contract/case-law-body-source";
import { noDecisionReviewFound } from "@stll/api-contract/case-law-reviews";
import { toSafeId } from "@stll/api-contract/safe-id";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { WHOLE_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window";
import {
  currentStatuteViewerFixture,
  historicalStatuteViewerFixture,
} from "@stll/legal-ast/fixtures/statute-viewer";

import { amendmentsNotTracked } from "../../src/__fixtures__/statute-amendments";

const AMENDMENTS_NOT_TRACKED = amendmentsNotTracked();

const absentText = {
  reason: "not_published",
  type: "absent",
} as const;
const decision = {
  extractionWarnings: [],
  caseNumber: "SYN 1/2026",
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  caseFile: { items: [], nextCursor: null, limit: 50 },
  appealReviews: noDecisionReviewFound(),
  citationCount: 0,
  citationsFrom: [],
  citationsNextCursor: null,
  citationsTo: [],
  country: "CZE",
  court: "Synthetic court",
  courtId: null,
  courtAbbreviation: null,
  courtTier: "other" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  decisionDate: "2026-01-01",
  decisionType: "Judgment",
  documentAst: null,
  documentAstSource: null,
  documentWindow: WHOLE_DOCUMENT_WINDOW,
  projectionDigest: null,
  hasDocument: true,
  documentPending: false,
  documentReadFailed: false,
  documentUnavailable: false,
  textIncompleteReason: null,
  textWithheldReason: null,
  documentUrl: null,
  ecli: null,
  fulltext:
    "Synthetic decision text for docked composer geometry.\n\nThe court considered the contract and resolved the claim.",
  headnote: absentText,
  id: toSafeId<"caseLawDecision">("019a0000-0000-7000-8000-000000000101"),
  identifiersOmitted: 0,
  identifiers: [
    { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: "SYN 1/2026" },
  ],
  judges: [],
  language: "cs",
  languageAlternates: [],
  languageGroupKey: null,
  metadata: {},
  resolution: { type: "direct" as const },
  sections: null,
  bodySource: { textSource: DECISION_BODY_TEXT_SOURCE.HOST },
  slug: "synthetic-dock-decision",
  source: {
    adapterKey: "synthetic",
    id: toSafeId<"caseLawSource">("019a0000-0000-7000-8000-000000000102"),
    name: "Synthetic fixture source",
    allowsDerivedAi: true,
  },
  aiUse: { text: true, publisherFields: true },
  sourceAttributionUrl: null,
  sourceLanguages: null,
  sourceUrl: null,
  textFields: {
    abstract: absentText,
    headnote: absentText,
    legalSentence: absentText,
    summary: absentText,
  },
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const languageAlternates = ["cs", "en"].map((language, index) => ({
  caseNumber: "SYN 2/2026",
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  country: decision.country,
  court: decision.court,
  decisionDate: decision.decisionDate,
  hasDocument: true,
  id:
    index === 0
      ? "019a0000-0000-7000-8000-000000000103"
      : "019a0000-0000-7000-8000-000000000104",
  language,
  slug: "synthetic-dock-bilingual-decision",
}));
const bilingualDecision = {
  ...decision,
  caseNumber: "SYN 2/2026",
  id: toSafeId<"caseLawDecision">("019a0000-0000-7000-8000-000000000104"),
  identifiersOmitted: 0,
  identifiers: [
    { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: "SYN 2/2026" },
  ],
  language: "en",
  languageAlternates,
  languageGroupKey: "synthetic-dock-bilingual",
  slug: "synthetic-dock-bilingual-decision",
};
const bilingualCzechDecision = {
  ...bilingualDecision,
  id: toSafeId<"caseLawDecision">("019a0000-0000-7000-8000-000000000103"),
  language: "cs",
};

const statute = {
  ...currentStatuteViewerFixture,
  statusDay: "2026-12-01",
  // Addressed by document id: the read tests no date.
  wordingCheck: "date_unchecked" as const,
  id: toSafeId<"legislationDocument">("019a0000-0000-7000-8000-000000000105"),
  pendingChanges: AMENDMENTS_NOT_TRACKED,
  documentWindow: WHOLE_DOCUMENT_WINDOW,
};
const olderStatute = {
  ...historicalStatuteViewerFixture,
  statusDay: "2026-12-01",
  wordingCheck: "date_unchecked" as const,
  id: toSafeId<"legislationDocument">("019a0000-0000-7000-8000-000000000107"),
  pendingChanges: AMENDMENTS_NOT_TRACKED,
  documentWindow: WHOLE_DOCUMENT_WINDOW,
};

const noProvisions = {
  capability: { type: "supported" as const, languages: ["cs"] },
  pendingSince: null,
  status: { type: "current" as const },
  generation: "synthetic-dock",
  publishedProjectionDigest: null,
  nextCursor: null,
  limit: 100,
  items: [],
  previews: [],
};
const noCitations = {
  nextCursor: null,
  limit: 50,
  items: [],
  tracking: "partly_tracked" as const,
  linkedOnlyByEcli: [],
  doctrineAvailability: "unavailable" as const,
};
const noLeadingCitations = {
  items: [],
  tracking: "partly_tracked" as const,
};
const treatmentCounts = {
  negative: 0,
  neutral: 0,
  positive: 0,
  supportive: 0,
  mixed: 0,
  unclassified: 0,
};
const citationSummary = {
  incoming: treatmentCounts,
  outgoing: treatmentCounts,
  precision: { status: "exact" as const },
  incomingTracking: "partly_tracked" as const,
  outgoingTracking: "partly_tracked" as const,
  incomingByYear: [],
};
const {
  citedBy: _citedBy,
  documentAst: _documentAst,
  documentWindow: _documentWindow,
  fulltext: _fulltext,
  sections: _sections,
  createdAt: _createdAt,
  updatedAt: _updatedAt,
  ...version
} = statute;
const versions = {
  items: [
    {
      ...version,
      amendedBy: AMENDMENTS_NOT_TRACKED,
      changes: null,
      isDefault: true,
    },
    {
      ...version,
      amendedBy: AMENDMENTS_NOT_TRACKED,
      changes: null,
      id: olderStatute.id,
      status: olderStatute.status,
      effectiveDate: olderStatute.effectiveDate,
      versionValidFrom: olderStatute.versionValidFrom,
      versionValidTo: olderStatute.versionValidTo,
      isDefault: false,
    },
  ],
  nextCursor: null,
  limit: 200,
};

export const dockedChatLegalPayloads = {
  decision,
  bilingualDecision,
  bilingualCzechDecision,
  statute,
  olderStatute,
  noProvisions,
  noCitations,
  noLeadingCitations,
  citationSummary,
  versions,
};
