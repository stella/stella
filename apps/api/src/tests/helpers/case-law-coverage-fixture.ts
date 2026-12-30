import type { readCaseLawCoverageHandler } from "@/api/handlers/case-law/decisions/coverage";
import type { PublisherCensus } from "@/api/lib/case-law/completeness-census-contract";

type CoverageResponse = Exclude<
  Awaited<ReturnType<typeof readCaseLawCoverageHandler>>,
  { message: string }
>;

const asOf = "2026-10-01T12:00:00.000Z";
const storedAsOf = "2026-09-30T12:00:00.000Z";

const publisherCensus = {
  type: "unknown",
  measurement: {
    aggregateUnit: "slice-memberships",
    verdict: "unmeasured",
    scopeStatus: "partial-publisher",
    outcome: "none-exposed",
    evidenceRef: "synthetic-fixture",
    measuredSlices: 0,
    expectedSlices: null,
    shortSlices: 0,
    publisher: null,
    stored: 0,
    withText: 0,
    observedAt: null,
    years: [],
    worstSlices: [],
  },
} satisfies PublisherCensus;
const base = {
  censusVerdict: "unmeasured",
  // As `caseLawCountryFreshness` states a country whose one source is a
  // fixed snapshot: nothing is expected to update.
  health: "snapshot",
  latestSourceSyncAt: null,
  sourcesBehind: 0,
  stored: { decisions: 150, asOf: storedAsOf },
  addedLastWeek: 5,
  unreadParts: [],
  completeness: {
    state: "unverified",
    measuredSources: 1,
    stored: 150,
    reported: 200,
    storedAsOf,
    completeSources: 0,
    incompleteSources: 0,
    unverifiedSources: 1,
    notMeasuredSources: 0,
    notCountedSources: 0,
  },
  sources: [
    {
      adapterKey: "synthetic-source",
      name: "Synthetic publisher",
      publicHomeUrl:
        "https://example.test/00000000-0000-4000-8000-000000000002",
      health: { state: "snapshot" },
      edition: { type: "snapshot", snapshotDate: "2025-03-06" },
      lastSyncAt: storedAsOf,
      decisionYearFrom: 1993,
      decisionYearTo: 2026,
      pendingTextCount: 3,
      publisherCensus,
      storedDecisions: 150,
      publishedDecisions: 100,
      courts: [{ court: "Nejvyšší soud", decisions: 100 }],
      knownGaps: {
        type: "not_reconciled",
        reason: "The source listing is not date-sliced.",
      },
      completeness: { state: "not-measured-yet", reasons: [] },
      addedLastWeek: 5,
    },
  ],
} as const;

/** The answer as the refresh stores it. */
export const CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE = {
  generatedAt: asOf,
  ingestionRun: { state: "running" },
  unreadParts: [],
  provisionProcessing: [],
  totals: {
    addedLastWeek: 10,
    searchable: 100,
    stored: { decisions: 300, asOf: storedAsOf },
  },
  countries: [
    {
      ...base,
      country: "CZE",
      availability: "searchable",
      censusVerdict: "unmeasured",
      searchable: 100,
      decisionYearFrom: 1993,
      decisionYearTo: 2026,
      courts: [
        {
          type: "court",
          court: "Nejvyšší soud",
          courtAbbreviation: "NS",
          tier: "supreme",
          decisions: 60,
          addedLastDay: 1,
          addedLastWeek: 5,
          updatedAt: storedAsOf,
        },
        {
          type: "tier",
          tier: "regional",
          courts: 8,
          decisions: 30,
          addedLastDay: 0,
          addedLastWeek: 0,
          updatedAt: null,
        },
        { type: "other-courts", tier: "other", courts: null, decisions: 10 },
      ],
    },
    { ...base, country: "SVK", availability: "in-preparation" },
    {
      ...base,
      stored: { decisions: 0, asOf: null },
      sources: base.sources.map((source) => ({
        ...source,
        storedDecisions: null,
      })),
      country: "EU",
      availability: "searchable",
      censusVerdict: "unmeasured",
      searchable: 0,
      decisionYearFrom: null,
      decisionYearTo: null,
      courts: null,
    },
  ],
} as const satisfies Omit<CoverageResponse, "freshness">;

/** The answer as a reader receives it, served a minute after it was computed. */
export const CASE_LAW_COVERAGE_FIXTURE = {
  ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
  freshness: { status: "current", ageSeconds: 60 },
} as const satisfies CoverageResponse;

const expectedSources = [
  {
    adapterKey: "synthetic-source",
    name: "Synthetic publisher",
    edition: { type: "snapshot", snapshotDate: "2025-03-06" },
    lastSyncAt: storedAsOf,
    health: { state: "snapshot" },
    storedAsOf: null,
    healthSentence: "Fixed snapshot",
    completeness: { state: "not-measured-yet", reasons: [] },
    completenessSentences: ["Not measured yet"],
    decisionYearFrom: 1993,
    decisionYearTo: 2026,
    pendingTextCount: 3,
    publisherCensus,
    knownGaps: {
      type: "not_reconciled",
      reason: "The source listing is not date-sliced.",
    },
  },
] as const;

const expectedHeadline = {
  health: "snapshot",
  latestSourceSyncAt: null,
  sourcesBehind: 0,
} as const;

export const CASE_LAW_COVERAGE_EXPECTED = {
  asOf,
  totals: { stored: { decisions: 300, asOf: storedAsOf } },
  freshness: CASE_LAW_COVERAGE_FIXTURE.freshness,
  ingestionRun: { state: "running" },
  ingestionRunSentence: null,
  countries: [
    {
      country: "CZE",
      availability: "searchable",
      ...expectedHeadline,
      stored: { decisions: 150, asOf: storedAsOf },
      censusVerdict: "unmeasured",
      decisions: 100,
      decisionYearFrom: 1993,
      decisionYearTo: 2026,
      sources: expectedSources,
      courts: [
        { type: "court", court: "Nejvyšší soud", decisions: 60 },
        { type: "tier", tier: "regional", courts: 8, decisions: 30 },
        { type: "other-courts", courts: null, decisions: 10 },
      ],
    },
    {
      country: "SVK",
      availability: "in-preparation",
      ...expectedHeadline,
      stored: { decisions: 150, asOf: storedAsOf },
      censusVerdict: "unmeasured",
      decisions: 150,
      decisionYearFrom: null,
      decisionYearTo: null,
      sources: expectedSources,
      courts: null,
    },
    {
      country: "EU",
      availability: "searchable",
      ...expectedHeadline,
      stored: { decisions: 0, asOf: null },
      censusVerdict: "unmeasured",
      decisions: 0,
      decisionYearFrom: null,
      decisionYearTo: null,
      sources: expectedSources,
      courts: null,
    },
  ],
};
