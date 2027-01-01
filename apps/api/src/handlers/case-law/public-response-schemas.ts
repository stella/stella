import * as v from "valibot";

import { COURT_TIER_LABELS } from "@stll/api-contract/case-law-court-tiers";
import { DECISION_TYPE_KINDS } from "@stll/api-contract/case-law-decision-types";
import { DOCTRINAL_TREATMENTS } from "@stll/api-contract/case-law-doctrine";
import { extractionWarningsSchema } from "@stll/api-contract/case-law-extraction-warnings";
import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import {
  CITATION_EVIDENCE_INCOMPLETE_REASONS,
  CITATION_TEXT_INCOMPLETE_REASONS,
  DECISION_TEXT_WITHHELD_REASON,
} from "@stll/api-contract/case-law-text-field";
import { CITATION_TRACKINGS } from "@stll/api-contract/citation-tracking";
import { CASE_LAW_SOURCE_ROWS_BOUND } from "@stll/case-law-ingestion-core/ingestion-constants";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";

import type {
  BrowseCalendar,
  BrowseCalendarPeriod,
  listBrowseCourtsHandler,
} from "@/api/handlers/case-law/decisions/browse-hubs";
import type {
  DecisionCitationRow,
  LeadingCitationRow,
  listLeadingCitationsHandler,
  summarizeDecisionCitationsHandler,
} from "@/api/handlers/case-law/decisions/citation-graph";
import {
  CITATION_TIMELINE_MAX_YEARS,
  LEADING_CITATIONS_PER_TREATMENT,
} from "@/api/handlers/case-law/decisions/citation-graph";
import type { CitationWithPassage } from "@/api/handlers/case-law/decisions/citation-passages";
import type { readCaseLawCoverageHandler } from "@/api/handlers/case-law/decisions/coverage";
import { CASE_LAW_TOTAL_REPORTER } from "@/api/handlers/case-law/decisions/coverage-health";
import { CASE_LAW_COVERAGE_YEARS_PER_SOURCE_BOUND } from "@/api/handlers/case-law/decisions/coverage-years";
import type { listDecisionFacetsHandler } from "@/api/handlers/case-law/decisions/facets";
import type {
  LatestDecision,
  LatestDecisionsByCourt,
  listLatestDecisionsHandler,
} from "@/api/handlers/case-law/decisions/latest";
import type { listDecisionsHandler } from "@/api/handlers/case-law/decisions/list";
import { languageAlternatesSchema } from "@/api/handlers/case-law/decisions/search-schema";
import { SHELF_TIER_LABEL_VALUES } from "@/api/handlers/case-law/decisions/shelf-courts";
import type {
  listSitemapShardDecisionsHandler,
  listSitemapShardsHandler,
} from "@/api/handlers/case-law/decisions/sitemap";
import type { readCaseLawCorpusStatusHandler } from "@/api/handlers/case-law/decisions/status";
import {
  CITATION_POLARITY_SOURCES,
  CITATION_TREATMENTS,
  SERVED_CITED_PARTS,
} from "@/api/lib/case-law/citation-vocabulary";
import {
  CENSUS_VERDICTS,
  publisherCensusSchema,
} from "@/api/lib/case-law/completeness-census-contract";
import { CASE_LAW_COVERAGE_FRESHNESS } from "@/api/lib/case-law/coverage-freshness";
import { CASE_LAW_COVERAGE_PARTS } from "@/api/lib/case-law/coverage-parts";
import {
  CASE_LAW_COMPLETENESS_REASON,
  CASE_LAW_COUNTRY_HEALTHS,
  caseLawSourceHealthSchema,
  sourceHealthQuery,
} from "@/api/lib/case-law/coverage-verdict-contract";
import { decisionHeadnotePreviewSchema } from "@/api/lib/case-law/decision-headnote-schema";
import {
  populationCountsFreshnessSchema,
  populationCountsReadFreshnessSchema,
} from "@/api/lib/case-law/population-count-freshness";
import {
  createPublicationProofFields,
  publicationCoverageBasisField,
} from "@/api/lib/case-law/publication-coverage-contract";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";
import {
  boundedString,
  nullableBoundedString,
} from "@/api/lib/search/response-text-bounds";
import type { FacetBucket } from "@/api/lib/search/types";

type Success<T extends (...args: never[]) => unknown> = Exclude<
  Awaited<ReturnType<T>>,
  { code: unknown; response: unknown } | { message: string }
>;

// Display caps cover the stored identity columns at four bytes per code point.
const identity = {
  id: resourceIdSchema("caseLawDecision"),
  caseNumber: boundedString(1024),
  slug: nullableBoundedString(1024),
  country: boundedString(12),
  court: boundedString(2048),
  language: boundedString(32),
};
const date = nullableBoundedString(128);
const numberOrNull = v.union([v.number(), v.null()]);
const headnote = decisionHeadnotePreviewSchema;
const decision = {
  ...identity,
  ecli: nullableBoundedString(1024),
  languageAlternates: languageAlternatesSchema,
  decisionDate: date,
  decisionType: nullableBoundedString(512),
};
const page = <T extends v.GenericSchema>(item: T, maxItems: number) =>
  v.object({
    items: v.pipe(v.array(item), v.maxLength(maxItems)),
    limit: v.number(),
    nextCursor: nullableBoundedString(4096),
  });
// A sitemap answers one whole index or shard: its limit is the fixed capacity
// and there is never a next page.
const sitemapPage = <T extends v.GenericSchema, TLimit extends number>(
  item: T,
  limit: TLimit,
) =>
  v.object({
    items: v.pipe(v.array(item), v.maxLength(limit)),
    limit: v.literal(limit),
    nextCursor: v.null(),
  });
export const listDecisionsResponseSchema = page(
  v.object({
    ...decision,
    caseNumberType: v.picklist(DECISION_PRIMARY_REFERENCE_TYPES),
    courtAbbreviation: nullableBoundedString(512),
    courtTier: v.picklist(COURT_TIER_LABELS),
    decisionTypeKind: v.union([v.picklist(DECISION_TYPE_KINDS), v.null()]),
    sourceUrl: nullableBoundedString(8192),
    headnote,
    citationCount: v.nullable(v.number()),
    createdAt: boundedString(128),
  } satisfies Record<
    keyof Success<typeof listDecisionsHandler>["items"][number],
    v.GenericSchema
  >),
  LIMITS.caseLawSearchPageSizeMax,
);
export const latestDecisionsResponseSchema = v.object({
  country: identity.country,
  courts: v.pipe(
    v.array(
      v.object({
        court: identity.court,
        tierLabel: v.picklist(SHELF_TIER_LABEL_VALUES),
        decisions: v.pipe(
          v.array(
            v.object({
              ...decision,
              headnote,
              citationCount: v.nullable(v.number()),
            } satisfies Record<keyof LatestDecision, v.GenericSchema>),
          ),
          v.maxLength(LIMITS.caseLawLatestPerCourt),
        ),
      } satisfies Record<keyof LatestDecisionsByCourt, v.GenericSchema>),
    ),
    v.maxLength(LIMITS.caseLawLatestCourts),
  ),
} satisfies Record<
  keyof Success<typeof listLatestDecisionsHandler>,
  v.GenericSchema
>);
export const browseCourtsResponseSchema = v.object({
  courts: v.pipe(
    v.array(identity.court),
    v.maxLength(LIMITS.caseLawBrowseCourtsMax),
  ),
  truncated: v.boolean(),
} satisfies Record<
  keyof Success<typeof listBrowseCourtsHandler>,
  v.GenericSchema
>);
export const browseCalendarResponseSchema = v.object({
  level: v.picklist(["years", "months", "days"]),
  // A court's years span at most the four-digit range the request admits.
  periods: v.pipe(
    v.array(
      v.object({
        value: v.number(),
        count: v.number(),
      } satisfies Record<keyof BrowseCalendarPeriod, v.GenericSchema>),
    ),
    v.maxLength(9000),
  ),
  undated: v.number(),
} satisfies Record<keyof BrowseCalendar, v.GenericSchema>);
const facet = v.object({
  value: boundedString(2048),
  label: v.exactOptional(boundedString(2048)),
  count: v.number(),
} satisfies Record<keyof FacetBucket, v.GenericSchema>);
export const decisionFacetsResponseSchema = v.object({
  countsFreshness: v.optional(populationCountsReadFreshnessSchema),
  country: v.pipe(v.array(facet), v.maxLength(LIMITS.caseLawFacetLimit)),
  court: v.pipe(v.array(facet), v.maxLength(LIMITS.caseLawFacetLimit)),
  year: v.pipe(v.array(facet), v.maxLength(LIMITS.caseLawYearFacetLimit)),
} satisfies Record<
  keyof Success<typeof listDecisionFacetsHandler>,
  v.GenericSchema
>);
const activity = {
  decisions: v.number(),
  addedLastDay: v.number(),
  addedLastWeek: v.number(),
  updatedAt: date,
};
const courtStatus = v.union([
  v.object({
    type: v.literal("court"),
    court: identity.court,
    courtAbbreviation: nullableBoundedString(512),
    tier: v.picklist(COURT_TIER_LABELS),
    ...activity,
  }),
  v.object({
    type: v.literal("tier"),
    tier: v.picklist(COURT_TIER_LABELS),
    courts: v.number(),
    ...activity,
  }),
  v.object({
    type: v.literal("other-courts"),
    tier: v.literal("other"),
    courts: v.union([v.number(), v.null()]),
    decisions: v.number(),
  }),
]);
const courts = v.pipe(
  v.array(courtStatus),
  v.maxLength(LIMITS.caseLawFacetLimit + 1),
);
const instant = boundedString(128);
/** A country's headline never reads failing, parked or not run. */
const countryHealth = v.picklist(CASE_LAW_COUNTRY_HEALTHS);
const ingestionRun = v.variant("state", [
  v.object({ state: v.literal("running") }),
  v.object({
    state: v.literal("not-running"),
    lastEventAt: v.nullable(instant),
  }),
]);
export const corpusStatusResponseSchema = v.object({
  sourceHealth: sourceHealthQuery,
  countsFreshness: v.optional(populationCountsReadFreshnessSchema),
  decisions: v.number(),
  updatedAt: date,
  health: countryHealth,
  latestSourceSyncAt: date,
  sourcesBehind: v.pipe(v.number(), v.integer(), v.minValue(0)),
  ingestionRun: v.nullable(ingestionRun),
  sources: v.pipe(
    v.array(
      v.object({
        adapterKey: boundedString(512),
        name: boundedString(2048),
        publicHomeUrl: boundedString(8192),
        health: caseLawSourceHealthSchema,
        lastSyncAt: date,
      }),
    ),
    v.maxLength(CASE_LAW_SOURCE_ROWS_BOUND),
  ),
} satisfies Record<
  keyof Success<typeof readCaseLawCorpusStatusHandler>,
  v.GenericSchema
>);
const relatedDecision = v.object({
  ...decision,
  courtAbbreviation: nullableBoundedString(2048),
  sourceUrl: nullableBoundedString(8192),
  caseNumberType: v.picklist(DECISION_PRIMARY_REFERENCE_TYPES),
  citationAuthority: v.number(),
} satisfies Record<
  keyof NonNullable<DecisionCitationRow["decision"]>,
  v.GenericSchema
>);
const polarityEvidence = v.object({
  source: v.union([v.picklist(CITATION_POLARITY_SOURCES), v.null()]),
  ruleId: v.union([resourceIdSchema("caseLawPolarityRule"), v.null()]),
  classifierVersion: nullableBoundedString(256),
  excerpt: nullableBoundedString(LIMITS.caseLawCitationPassageChars),
});

const citationFields = {
  id: resourceIdSchema("caseLawCitation"),
  citationText: nullableBoundedString(16_384),
  textWithheldReason: v.union([
    v.literal(DECISION_TEXT_WITHHELD_REASON.SOURCE_LICENCE),
    v.null(),
  ]),
  extractionWarnings: extractionWarningsSchema,
  textIncompleteReason: v.union([
    v.picklist(CITATION_TEXT_INCOMPLETE_REASONS),
    v.null(),
  ]),
  sectionIndex: numberOrNull,
  treatment: v.picklist(CITATION_TREATMENTS),
  doctrine: v.union([
    v.picklist([...DOCTRINAL_TREATMENTS, "unread"]),
    v.null(),
  ]),
  decision: v.union([relatedDecision, v.null()]),
} satisfies Record<
  keyof Omit<
    CitationWithPassage,
    "passage" | "evidenceIncompleteReason" | "polarityEvidence" | "citedPart"
  >,
  v.GenericSchema
>;
const citation = v.union([
  v.object({
    ...citationFields,
    evidenceIncompleteReason: v.null(),
    polarityEvidence,
    citedPart: v.picklist(SERVED_CITED_PARTS),
  }),
  v.object({
    ...citationFields,
    evidenceIncompleteReason: v.picklist(CITATION_EVIDENCE_INCOMPLETE_REASONS),
    polarityEvidence: v.null(),
    citedPart: v.null(),
  }),
]);
// A leading citation always names a held decision; only the general list
// carries unresolved rows.
const leadingCitation = v.object({
  id: resourceIdSchema("caseLawCitation"),
  citationText: boundedString(16_384),
  sectionIndex: numberOrNull,
  treatment: v.picklist(CITATION_TREATMENTS),
  decision: relatedDecision,
} satisfies Record<keyof LeadingCitationRow, v.GenericSchema>);
export const citationsResponseSchema = v.object({
  ...page(citation, LIMITS.caseLawSearchPageSizeMax).entries,
  tracking: v.picklist(CITATION_TRACKINGS),
  linkedOnlyByEcli: v.pipe(
    v.array(v.picklist(CASE_LAW_JURISDICTIONS)),
    v.maxLength(CASE_LAW_JURISDICTIONS.length),
  ),
  doctrineAvailability: v.picklist(["available", "unavailable"]),
});
export const leadingCitationsResponseSchema = v.object({
  tracking: v.picklist(CITATION_TRACKINGS),
  items: v.pipe(
    v.array(leadingCitation),
    v.maxLength(CITATION_TREATMENTS.length * LEADING_CITATIONS_PER_TREATMENT),
  ),
} satisfies Record<
  keyof Success<typeof listLeadingCitationsHandler>,
  v.GenericSchema
>);
// Omission means no treatment was recorded in the read window.
const treatmentCounts = v.entriesFromList(
  CITATION_TREATMENTS,
  v.exactOptional(v.pipe(v.number(), v.integer(), v.minValue(1))),
);
export const citationSummaryResponseSchema = v.object({
  incoming: v.object(treatmentCounts),
  outgoing: v.object(treatmentCounts),
  precision: v.union([
    v.object({ status: v.literal("exact") }),
    v.object({
      status: v.literal("bounded"),
      capped: v.object({ incoming: v.boolean(), outgoing: v.boolean() }),
    }),
  ]),
  incomingTracking: v.picklist(CITATION_TRACKINGS),
  outgoingTracking: v.picklist(CITATION_TRACKINGS),
  incomingByYear: v.pipe(
    v.array(v.object({ ...treatmentCounts, year: v.number() })),
    v.maxLength(CITATION_TIMELINE_MAX_YEARS),
  ),
} satisfies Record<
  keyof Success<typeof summarizeDecisionCitationsHandler>,
  v.GenericSchema
>);
export const sitemapShardsResponseSchema = sitemapPage(
  v.object({
    bucket: boundedString(128),
    country: boundedString(12),
    lastmod: date,
    month: boundedString(8),
    year: boundedString(32),
  } satisfies Record<
    keyof Success<typeof listSitemapShardsHandler>["items"][number],
    v.GenericSchema
  >),
  LIMITS.caseLawSitemapIndexEntryLimit,
);
const sitemapDecision = { ...identity, updatedAt: boundedString(128) };
export const sitemapDecisionsResponseSchema = sitemapPage(
  v.object({
    ...sitemapDecision,
    languageAlternates: v.pipe(
      v.array(v.object(sitemapDecision)),
      v.maxLength(LIMITS.caseLawLanguageAlternatesPerGroupMax),
    ),
  } satisfies Record<
    keyof Success<typeof listSitemapShardDecisionsHandler>["items"][number],
    v.GenericSchema
  >),
  LIMITS.caseLawSitemapShardUrlLimit,
);
const stored = v.object({ decisions: v.number(), asOf: date });
const completeness = v.object({
  state: v.picklist([
    "complete",
    "incomplete",
    "unverified",
    "not-measured-yet",
  ]),
  measuredSources: v.number(),
  stored: v.number(),
  reported: v.number(),
  storedAsOf: date,
  completeSources: v.number(),
  incompleteSources: v.number(),
  unverifiedSources: v.number(),
  notMeasuredSources: v.number(),
  notCountedSources: v.number(),
});
const measurement = {
  stored: v.number(),
  storedAsOf: boundedString(128),
  reported: v.number(),
  reportedAsOf: boundedString(128),
  reportedBy: v.enum(CASE_LAW_TOTAL_REPORTER),
  publisherStatement: v.nullable(
    v.variant("type", [
      v.object({ type: v.picklist(["stated-total", "search-results"]) }),
      v.object({
        type: v.literal("derived"),
        arithmetic: v.picklist(["sum", "difference"]),
      }),
    ]),
  ),
};
const publishedCountUnreadable = v.object({
  type: v.literal(CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE),
  since: instant,
});
const completenessReason = v.variant("type", [
  v.object({
    type: v.picklist([
      CASE_LAW_COMPLETENESS_REASON.SELF_MEASURED,
      CASE_LAW_COMPLETENESS_REASON.SNAPSHOT_DENOMINATOR,
      CASE_LAW_COMPLETENESS_REASON.OPERATOR_STATED,
      CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT,
      CASE_LAW_COMPLETENESS_REASON.HELD_EXCEEDS_PUBLISHED,
      CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER,
      CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_READ_NOT_RECORDED,
      CASE_LAW_COMPLETENESS_REASON.NOT_RECONCILED,
      CASE_LAW_COMPLETENESS_REASON.UPDATES_NOT_CURRENT,
    ]),
  }),
  v.object({
    type: v.picklist([
      CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE,
      CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_STALE,
    ]),
    asOf: instant,
  }),
  publishedCountUnreadable,
]);
/** The one reason a source with nothing to compare yet can carry. */
const earlyReasons = v.pipe(v.array(publishedCountUnreadable), v.maxLength(1));
const sourceCompleteness = v.variant("state", [
  v.object({ state: v.literal("complete"), ...measurement }),
  v.object({
    state: v.literal("incomplete"),
    missing: v.number(),
    ...measurement,
  }),
  v.object({
    state: v.literal("unverified"),
    // At most one of each reason, so bounded by the reason list.
    reasons: v.pipe(
      v.tupleWithRest([completenessReason], completenessReason),
      v.maxLength(Object.keys(CASE_LAW_COMPLETENESS_REASON).length),
    ),
    ...measurement,
  }),
  v.object({ state: v.literal("not-measured-yet"), reasons: earlyReasons }),
  v.object({ state: v.literal("not-counted-yet"), reasons: earlyReasons }),
]);
/**
 * The parts a refresh could not read. A summary stored before the field
 * existed was only ever stored complete, so its absence reads as none.
 */
const unreadParts = v.optional(
  v.pipe(
    v.array(v.picklist(CASE_LAW_COVERAGE_PARTS)),
    v.maxLength(CASE_LAW_COVERAGE_PARTS.length),
  ),
  [],
);
const {
  summary: publicationProofSummaryFields,
  year: publicationProofYearFields,
} = createPublicationProofFields(boundedString);

const coverageCourt = v.object({
  court: v.nullable(identity.court),
  decisions: v.number(),
});
const coverageCourtsList = v.pipe(
  v.array(coverageCourt),
  v.maxLength(LIMITS.caseLawCoverageSourceCourtsMax + 1),
);
const coverageOmittedCourts = v.object({
  courts: v.pipe(v.number(), v.integer(), v.minValue(1)),
  decisions: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

const coverageSourceEntries = {
  adapterKey: boundedString(512),
  name: boundedString(2048),
  publicHomeUrl: boundedString(8192),
  health: caseLawSourceHealthSchema,
  edition: v.variant("type", [
    v.object({ type: v.literal("live") }),
    v.object({
      type: v.literal("snapshot"),
      snapshotDate: boundedString(10),
    }),
  ]),
  lastSyncAt: date,
  decisionYearFrom: numberOrNull,
  decisionYearTo: numberOrNull,
  pendingTextCount: v.number(),
  publisherCensus: publisherCensusSchema,
  storedDecisions: numberOrNull,
  storedAsOf: v.optional(date),
  publishedDecisions: v.number(),
  courts: coverageCourtsList,
  courtNotStatedDecisions: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(0)),
  ),
  courtsOmitted: v.optional(coverageOmittedCourts),
  knownGaps: v.union([
    v.object({
      type: v.literal("not_reconciled"),
      reason: boundedString(2048),
    }),
    v.object({
      type: v.literal("reconciled"),
      basis: publicationCoverageBasisField,
      summary: v.object({
        ...publicationProofSummaryFields,
        missing: v.number(),
        shortSlices: v.number(),
        unlistedSlices: v.number(),
        notYetSurveyedSlices: v.optional(v.number()),
      }),
      years: v.pipe(
        v.array(
          v.union([
            v.object({
              ...publicationProofYearFields,
              type: v.literal("complete"),
            }),
            v.object({
              ...publicationProofYearFields,
              type: v.literal("rechecks_incomplete"),
            }),
            v.object({
              ...publicationProofYearFields,
              type: v.literal("gaps"),
              missing: v.number(),
              shortSlices: v.number(),
            }),
            v.object({
              ...publicationProofYearFields,
              type: v.literal("unlisted"),
              missing: v.number(),
              shortSlices: v.number(),
              unlistedSlices: v.number(),
              cannotFitSlices: v.optional(v.number()),
              notYetSurveyedSlices: v.optional(v.number()),
            }),
            v.object({
              ...publicationProofYearFields,
              type: v.literal("not_yet_surveyed"),
              missing: v.number(),
              shortSlices: v.number(),
              notYetSurveyedSlices: v.number(),
            }),
          ]),
        ),
        v.maxLength(CASE_LAW_COVERAGE_YEARS_PER_SOURCE_BOUND),
      ),
    }),
  ]),
  completeness: sourceCompleteness,
  addedLastWeek: numberOrNull,
};

const countryCoverageBase = {
  // An enum record keeps the literal union; a mapped array would widen it.
  country: v.enum(
    Object.fromEntries(
      CASE_LAW_JURISDICTIONS.map((country) => [country, country]),
    ),
  ),
  health: countryHealth,
  latestSourceSyncAt: date,
  sourcesBehind: v.pipe(v.number(), v.integer(), v.minValue(0)),
  stored,
  addedLastWeek: numberOrNull,
  completeness,
  censusVerdict: v.picklist(CENSUS_VERDICTS),
  unreadParts,
};

const countryCoverage = {
  ...countryCoverageBase,
  sources: v.pipe(
    v.array(v.object(coverageSourceEntries)),
    v.maxLength(CASE_LAW_SOURCE_ROWS_BOUND),
  ),
};

const storedCountryCoverage = {
  ...countryCoverageBase,
  sources: v.pipe(
    v.array(
      v.object({
        ...coverageSourceEntries,
        allCourts: v.optional(coverageCourtsList),
      }),
    ),
    v.maxLength(CASE_LAW_SOURCE_ROWS_BOUND),
  ),
};
const provisionProcessingState = v.union([
  v.object({
    type: v.literal("available"),
    pendingCount: boundedString(128),
    oldestPendingAt: nullableBoundedString(128),
    sampledAt: boundedString(128),
    revision: v.number(),
    scopeGeneration: v.number(),
  }),
  v.object({
    type: v.literal("notSupportedYet"),
    reason: v.picklist([
      "no_profile",
      "no_multilingual_profile",
      "language_not_supported",
      "unknown_jurisdiction",
    ]),
  }),
  v.object({
    type: v.literal("unavailable"),
    reason: v.picklist([
      "state_not_seeded",
      "scope_inactive",
      "revision_unavailable",
      "read_failed",
    ]),
    lastSampledAt: nullableBoundedString(128),
  }),
]);

const coverageSnapshotBase = {
  // Existing stored summaries predate the population fold metadata.
  countsFreshness: v.optional(populationCountsFreshnessSchema),
  generatedAt: boundedString(128),
  ingestionRun,
  unreadParts,
  provisionProcessing: v.pipe(
    v.array(
      v.object({
        country: countryCoverage.country,
        state: provisionProcessingState,
      }),
    ),
    v.maxLength(CASE_LAW_JURISDICTIONS.length),
  ),
  totals: v.object({
    addedLastWeek: v.nullable(v.number()),
    searchable: v.nullable(v.number()),
    stored,
  }),
};

/** The answer the scheduler stores, before a reader states its age. */
export const coverageSnapshotSchema = v.object({
  ...coverageSnapshotBase,
  countries: v.pipe(
    v.array(
      v.union([
        v.object({
          ...storedCountryCoverage,
          availability: v.literal("searchable"),
          searchable: v.number(),
          decisionYearFrom: numberOrNull,
          decisionYearTo: numberOrNull,
          courts: v.union([courts, v.null()]),
        }),
        v.object({
          ...storedCountryCoverage,
          availability: v.literal("in-preparation"),
        }),
      ]),
    ),
    v.maxLength(CASE_LAW_JURISDICTIONS.length),
  ),
});

export const coverageResponseSchema = v.object({
  ...coverageSnapshotBase,
  countries: v.pipe(
    v.array(
      v.union([
        v.object({
          ...countryCoverage,
          availability: v.literal("searchable"),
          searchable: v.number(),
          decisionYearFrom: numberOrNull,
          decisionYearTo: numberOrNull,
          courts: v.union([courts, v.null()]),
        }),
        v.object({
          ...countryCoverage,
          availability: v.literal("in-preparation"),
        }),
      ]),
    ),
    v.maxLength(CASE_LAW_JURISDICTIONS.length),
  ),
  freshness: v.object({
    status: v.picklist(Object.values(CASE_LAW_COVERAGE_FRESHNESS)),
    ageSeconds: v.number(),
  }),
} satisfies Record<
  keyof Success<typeof readCaseLawCoverageHandler>,
  v.GenericSchema
>);
