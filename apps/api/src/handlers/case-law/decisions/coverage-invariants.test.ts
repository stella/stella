import { Result } from "better-result";
import { expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { directoryCourtIdentities } from "@stll/api-contract/court-identity";
import {
  PUBLIC_COUNTRY_UNAVAILABLE_STATUS,
  publicCountryUnavailable,
} from "@stll/api-contract/public-country-capability";
import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";

import * as coverageModule from "@/api/handlers/case-law/decisions/coverage";
import {
  CASE_LAW_COVERAGE_AVAILABILITY,
  caseLawSourcePlacement,
  coverageForV2,
  latestCoverageAttemptAt,
  readStoredCaseLawCoverage,
  storedCoverageAnswerReadable,
} from "@/api/handlers/case-law/decisions/coverage";
import { caseLawIngestionRun } from "@/api/handlers/case-law/decisions/coverage-health";
import { caseLawIngestionRunSentence } from "@/api/handlers/case-law/decisions/coverage-verdict-sentences";
import { coverageForQuery } from "@/api/handlers/case-law/decisions/read-coverage";
import {
  coverageResponseSchema,
  coverageSnapshotSchema,
} from "@/api/handlers/case-law/public-response-schemas";
import { publicCaseLawRoute } from "@/api/handlers/case-law/public-routes";
import { createHttpApp } from "@/api/http/app";
import { PRIVATE_CACHE_CONTROL, responseCachePolicy } from "@/api/http/cache";
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { boundedString } from "@/api/lib/search/response-text-bounds";
import { CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE } from "@/api/tests/helpers/case-law-coverage-fixture";
import { loadCoverageWithTestReaders } from "@/api/tests/helpers/case-law-coverage-readers";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { serveForTest } from "@/api/tests/helpers/test-server";

// origin/main df78ebd6967. Only the source discriminator changed. Freeze
// every former branch independently of the current health constants.
const instant = boundedString(128);
const storedCount = v.optional(v.literal("stale"));
const legacyHealth = v.variant("state", [
  v.object({
    storedCount,
    state: v.picklist(["current", "delayed", "stalled"]),
    lastSyncAt: instant,
  }),
  v.object({
    storedCount,
    state: v.literal("failing"),
    since: instant,
    failedAttempts: v.number(),
    lastSyncAt: v.nullable(instant),
  }),
  v.object({
    storedCount,
    state: v.literal("not-run"),
    lastAttemptAt: v.nullable(instant),
    lastSyncAt: v.nullable(instant),
  }),
  v.object({
    storedCount,
    state: v.picklist(["disabled", "snapshot", "unknown"]),
  }),
]);
const legacyCountries = v.object({
  countries: v.array(
    v.object({
      health: v.picklist([
        "current",
        "delayed",
        "stalled",
        "disabled",
        "snapshot",
        "unknown",
      ]),
      sources: v.array(v.object({ health: legacyHealth })),
    }),
  ),
});
const legacyResponse = v.intersect([coverageResponseSchema, legacyCountries]);

test("old open page + new server", () => {
  const [country] = CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries;
  const [template] = country.sources;
  const lastSyncAt = "2026-09-19T12:00:00.000Z";
  const standing = Array.from({ length: 5 }, (_, i) => ({
    ...template,
    adapterKey: `standing-${i}`,
    edition: { type: "live" },
    health: { state: "current", lastSyncAt: template.lastSyncAt },
  }));
  const manual = (adapterKey: string) => ({
    ...template,
    adapterKey,
    edition: { type: "live" },
    lastSyncAt,
    health: { state: "stalled", lastSyncAt },
  });
  const countries = [
    { ...country, sources: [...standing, manual(ADAPTER_KEYS.CZ_NS_SBIRKA)] },
    { ...country, country: "ESP", sources: [manual(ADAPTER_KEYS.ES_TC_BOE)] },
    {
      ...country,
      country: "ITA",
      sources: [manual(ADAPTER_KEYS.IT_CONSTITUTIONAL)],
    },
  ].map((entry) => ({
    ...entry,
    health: "delayed",
    sourcesBehind: 1,
    latestSourceSyncAt: entry.sources.at(0)?.lastSyncAt,
    stored: {
      ...entry.stored,
      decisions: entry.sources.length * template.storedDecisions,
    },
    searchable: entry.sources.length * template.publishedDecisions,
    addedLastWeek: entry.sources.length * template.addedLastWeek,
  }));
  const count = countries.flatMap(({ sources }) => sources).length;
  const answer = {
    ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
    countries,
    totals: {
      stored: {
        ...country.stored,
        decisions: count * template.storedDecisions,
      },
      searchable: count * template.publishedDecisions,
      addedLastWeek: count * template.addedLastWeek,
    },
  };
  expect(storedCoverageAnswerReadable(answer)).toBe(true);
  const read = readStoredCaseLawCoverage({ answer, policyCurrent: true });
  if ("message" in read) {
    expect.unreachable(read.message);
  }
  const czechia =
    read.answer.countries.at(0) ?? expect.unreachable("Missing Czech coverage");
  expect(czechia).toMatchObject({
    health: "current",
    sourcesBehind: 0,
    latestSourceSyncAt: template.lastSyncAt,
  });
  expect(czechia.sources.at(-1)?.health).toEqual({
    state: "on-request",
    lastSyncAt,
    failure: null,
  });
  const response = {
    ...read.answer,
    freshness: { status: "current", ageSeconds: 0 },
  } as const;
  const scheduled = coverageForQuery(response, { sourceHealth: "schedule" });
  expect(scheduled).toMatchObject({ sourceHealth: "schedule" });
  expect(v.is(legacyResponse, scheduled)).toBe(false);
  expect(
    v.parse(coverageResponseSchema, scheduled).countries.at(0)?.sources.at(-1)
      ?.health.state,
  ).toBe("on-request");
  const legacy = v.parse(legacyResponse, coverageForQuery(response, {}));
  expect(legacy.countries.at(0)).toMatchObject({
    health: "current",
    sourcesBehind: 0,
  });
  const rows = legacy.countries.flatMap(({ sources }) => sources);
  expect(rows.filter(({ health }) => health.state === "current")).toHaveLength(
    5,
  );
  expect(legacy.totals).toEqual(answer.totals);
  expect(legacy.countries).toMatchObject(
    countries.map((entry) => ({
      country: entry.country,
      stored: entry.stored,
      searchable: entry.searchable,
      addedLastWeek: entry.addedLastWeek,
      sources: entry.sources.map((source) => ({
        adapterKey: source.adapterKey,
        lastSyncAt: source.lastSyncAt,
      })),
    })),
  );
  for (const { sources, completeness } of legacy.countries) {
    expect(sources.at(-1)?.health).toEqual({ state: "stalled", lastSyncAt });
    expect(sources).toHaveLength(
      completeness.measuredSources +
        completeness.notMeasuredSources +
        completeness.notCountedSources,
    );
  }
});

test("a manual sync leaves the scheduled update sentence dated to the last standing event", () => {
  const now = new Date("2026-12-30T12:00:00Z");
  const lastEventAt = latestCoverageAttemptAt([
    {
      adapterKey: ADAPTER_KEYS.CZ_NS,
      lastAttemptAt: new Date("2026-12-20T12:00:00Z"),
    },
    { adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA, lastAttemptAt: now },
  ]);
  expect(
    caseLawIngestionRunSentence(caseLawIngestionRun({ lastEventAt, now })),
  ).toBe("Scheduled updates have not run since 2026-12-20.");
});

test("the v2 summary remains readable during rollout and preserves manual checks", () => {
  const [country] = CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries;
  const [template] = country.sources;

  const legacySummary = v.object({
    answer: v.intersect([coverageSnapshotSchema, legacyCountries]),
    policyCurrent: v.boolean(),
  });
  for (const [lastSyncAt, state] of [
    [template.lastSyncAt, "current"],
    ["2026-09-28T12:00:00.000Z", "delayed"],
    ["2026-09-19T12:00:00.000Z", "stalled"],
    [null, "unknown"],
  ] as const) {
    for (const failure of [
      null,
      { since: template.lastSyncAt, failedAttempts: 3 },
    ]) {
      const health = {
        state: "on-request",
        lastSyncAt,
        failure,
        storedCount: "stale",
      } as const;
      const answer = {
        ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
        countries: [
          {
            ...country,
            health: "unknown",
            sources: [
              {
                ...template,
                lastSyncAt,
                adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
                edition: { type: "live" },
                health,
              },
            ],
          },
        ],
      } as const;
      expect(v.is(legacySummary, { answer, policyCurrent: true })).toBe(false);
      const summary = { answer: coverageForV2(answer), policyCurrent: true };
      const legacy = v.parse(legacySummary, summary);
      expect(legacy.answer.countries.at(0)?.sources.at(0)).toMatchObject({
        lastSyncAt,
        health: {
          state: failure === null ? state : "failing",
          storedCount: "stale",
        },
      });
      expect(storedCoverageAnswerReadable(legacy.answer)).toBe(true);
      const read = readStoredCaseLawCoverage(legacy);
      if ("message" in read) {
        expect.unreachable(read.message);
      }
      expect(read.answer.countries.at(0)?.sources.at(0)?.health).toEqual(
        health,
      );
      expect(read.answer.countries.at(0)?.health).toBe("unknown");
    }
  }
});

test("manual comparisons from v2 become unverified at both source and country level", () => {
  const snapshot = CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE;
  const [country] = snapshot.countries;
  const [source] = country.sources;
  for (const state of ["complete", "incomplete"] as const) {
    const measurement = {
      stored: 10,
      storedAsOf: source.lastSyncAt,
      reported: state === "complete" ? 10 : 11,
      reportedAsOf: source.lastSyncAt,
      reportedBy: "publisher",
      publisherStatement: null,
    } as const;
    const read = readStoredCaseLawCoverage({
      policyCurrent: true,
      answer: {
        ...snapshot,
        countries: [
          {
            ...country,
            health: "current",
            latestSourceSyncAt: source.lastSyncAt,
            completeness: {
              ...country.completeness,
              state,
              stored: measurement.stored,
              reported: measurement.reported,
              completeSources: state === "complete" ? 1 : 0,
              incompleteSources: state === "incomplete" ? 1 : 0,
              unverifiedSources: 0,
            },
            sources: [
              {
                ...source,
                adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
                edition: { type: "live" },
                health: { state: "current", lastSyncAt: source.lastSyncAt },
                completeness: {
                  ...measurement,
                  state,
                  ...(state === "incomplete" && { missing: 1 }),
                },
              },
            ],
          },
        ],
      },
    });
    if ("message" in read) {
      expect.unreachable(read.message);
    }
    const row = read.answer.countries.at(0);
    expect(row?.sources.at(0)?.completeness).toEqual({
      ...measurement,
      state: "unverified",
      reasons: [{ type: "updates-not-current" }],
    });
    expect(row?.completeness).toMatchObject({
      state: "unverified",
      unverifiedSources: 1,
      completeSources: 0,
      incompleteSources: 0,
    });
  }
});

test("a stored country without a headline gets the one its sources state as of the summary", () => {
  const [czechia] = CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries;
  const [template] = czechia.sources;
  const unheaded = Object.fromEntries(
    Object.entries(czechia).filter(
      ([key]) => key !== "latestSourceSyncAt" && key !== "sourcesBehind",
    ),
  );
  const live = (adapterKey: string, health: Record<string, unknown>) => ({
    ...template,
    adapterKey,
    health,
    edition: { type: "live" },
  });
  const read = readStoredCaseLawCoverage({
    policyCurrent: true,
    answer: {
      ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      countries: [
        {
          ...unheaded,
          sources: [
            live("synthetic-current", {
              state: "current",
              lastSyncAt: "2026-10-01T10:00:00.000Z",
            }),
            live("synthetic-stalled", {
              state: "stalled",
              lastSyncAt: "2026-09-12T10:00:00.000Z",
            }),
            // A sync stamped after the summary reads unknown: it states no
            // time, however new its stored stamp.
            {
              ...live("synthetic-unknown", { state: "unknown" }),
              lastSyncAt: "2026-10-05T00:00:00.000Z",
            },
          ],
        },
      ],
    },
  });

  expect(read).toMatchObject({
    answer: {
      countries: [
        {
          country: "CZE",
          latestSourceSyncAt: "2026-10-01T10:00:00.000Z",
          sourcesBehind: 2,
        },
      ],
    },
  });
});

test("coverage year bounds cannot read capped facet years", async () => {
  const earliestYear = 1980;
  const latestYear = 2026;
  const mostFrequentYears = Array.from(
    { length: LIMITS.caseLawFacetLimit },
    (_, index) => 2000 + index,
  );
  const allFacetYears = [earliestYear, ...mostFrequentYears, latestYear];
  const cappedFacetYears = allFacetYears
    .map((year) => ({ value: String(year), count: year < 2000 ? 1 : 2 }))
    .toSorted((left, right) => right.count - left.count)
    .slice(0, LIMITS.caseLawFacetLimit);

  expect(allFacetYears).toHaveLength(LIMITS.caseLawFacetLimit + 2);
  expect(cappedFacetYears.map(({ value }) => value)).not.toContain(
    String(earliestYear),
  );
  expect(cappedFacetYears.map(({ value }) => value)).not.toContain(
    String(latestYear),
  );

  const coverage = await loadCoverageWithTestReaders({
    excludedSourceIds: [],
    onPartialFailure: () => undefined,
    now: new Date("2026-10-22T00:00:00.000Z"),
    readSources: async () => [
      {
        id: createSafeId<"caseLawSource">(),
        adapterKey: ADAPTER_KEYS.CZ_NS,
        enabled: true,
        lastSyncAt: null,
        importSnapshotDate: null,
        reportedTotal: null,
        reportedTotalAsOf: null,
        reportedTotalOrigin: null,
        reportedTotalReadAt: null,
        reportedTotalUnreadableSince: null,
        failureRun: null,
        lastAttemptAt: null,
        storedTotal: null,
        storedTotalAsOf: null,
        decisionYearFrom: earliestYear,
        decisionYearTo: latestYear,
        pendingTextCount: 0,
        courts: [],
        publishedDecisions: 0,
      },
    ],
    readArrivals: async () => new Map(),
    readCensus: async () => new Map(),
    readYearCompleteness: async () => new Map(),
    readFacets: async (country) =>
      Result.ok({
        country: [{ value: country, count: allFacetYears.length }],
        court: [],
        year: cappedFacetYears,
      }),
    readCourts: async () => [],
  });

  expect(Result.isOk(coverage)).toBe(true);
  if (Result.isError(coverage)) {
    throw coverage.error;
  }
  expect(coverage.value.countries).toHaveLength(1);
  expect(coverage.value.countries.at(0)).toMatchObject({
    availability: CASE_LAW_COVERAGE_AVAILABILITY.SEARCHABLE,
    decisionYearFrom: earliestYear,
    decisionYearTo: latestYear,
  });
});

test("an unread slice ledger leaves every source not reconciled, never failing the page", async () => {
  const coverage = await loadCoverageWithTestReaders({
    excludedSourceIds: [],
    onPartialFailure: () => undefined,
    now: new Date("2026-10-22T00:00:00.000Z"),
    readSources: async () => [
      {
        id: createSafeId<"caseLawSource">(),
        adapterKey: ADAPTER_KEYS.CZ_NS,
        enabled: true,
        lastSyncAt: null,
        importSnapshotDate: null,
        reportedTotal: null,
        reportedTotalAsOf: null,
        reportedTotalOrigin: null,
        reportedTotalReadAt: null,
        reportedTotalUnreadableSince: null,
        failureRun: null,
        lastAttemptAt: null,
        storedTotal: null,
        storedTotalAsOf: null,
        decisionYearFrom: 1993,
        decisionYearTo: 2026,
        pendingTextCount: 0,
        courts: [],
        publishedDecisions: 0,
      },
    ],
    readArrivals: async () => new Map(),
    readCensus: async () => new Map(),
    readYearCompleteness: async () => {
      throw new Error("The slice ledger read was cancelled");
    },
    readFacets: async (country) =>
      Result.ok({
        country: [{ value: country, count: 1 }],
        court: [],
        year: [],
      }),
    readCourts: async () => [],
  });

  if (Result.isError(coverage)) {
    throw coverage.error;
  }
  expect(coverage.value.countries.at(0)?.sources).toEqual([
    expect.objectContaining({
      knownGaps: {
        type: "not_reconciled",
        reason: "Slice completeness could not be read.",
      },
    }),
  ]);
});

test("a bulk import with no completed run is left off the page without a report", async () => {
  const analytics = installRecordingAnalytics();
  const logs = installRecordingLogger();
  try {
    const source = (adapterKey: string) => ({
      id: createSafeId<"caseLawSource">(),
      adapterKey,
      enabled: true,
      lastSyncAt: null,
      importSnapshotDate: null,
      reportedTotal: null,
      reportedTotalAsOf: null,
      reportedTotalOrigin: null,
      reportedTotalReadAt: null,
      reportedTotalUnreadableSince: null,
      failureRun: null,
      lastAttemptAt: null,
      storedTotal: null,
      storedTotalAsOf: null,
      decisionYearFrom: 1993,
      decisionYearTo: 2026,
      pendingTextCount: 0,
      courts: [],
      publishedDecisions: 0,
    });
    const coverage = await loadCoverageWithTestReaders({
      excludedSourceIds: [],
      onPartialFailure: () => undefined,
      now: new Date("2026-10-22T00:00:00.000Z"),
      readSources: async () => [
        source(ADAPTER_KEYS.CZ_NS),
        source(IMPORT_SOURCE_KEYS.COURTLISTENER),
      ],
      readArrivals: async () => new Map(),
      readCensus: async () => new Map(),
      readYearCompleteness: async () => new Map(),
      readFacets: async (country) =>
        Result.ok({
          country: [{ value: country, count: 1 }],
          court: [],
          year: [],
        }),
      readCourts: async () => [],
    });

    if (Result.isError(coverage)) {
      throw coverage.error;
    }
    expect(coverage.value.countries.map(({ country }) => country)).toEqual([
      "CZE",
    ]);
    expect(analytics.exceptions()).toHaveLength(0);
  } finally {
    logs.restore();
    analytics.restore();
  }
});

test("a bulk import with a recorded snapshot is placed with that snapshot as its edition", async () => {
  const coverage = await loadCoverageWithTestReaders({
    excludedSourceIds: [],
    onPartialFailure: () => undefined,
    now: new Date("2026-11-17T00:00:00.000Z"),
    readSources: async () => [
      {
        id: createSafeId<"caseLawSource">(),
        adapterKey: IMPORT_SOURCE_KEYS.COURTLISTENER,
        enabled: true,
        lastSyncAt: null,
        importSnapshotDate: "2026-10-31",
        reportedTotal: null,
        reportedTotalAsOf: null,
        reportedTotalOrigin: null,
        reportedTotalReadAt: null,
        reportedTotalUnreadableSince: null,
        failureRun: null,
        lastAttemptAt: null,
        storedTotal: null,
        storedTotalAsOf: null,
        decisionYearFrom: 1754,
        decisionYearTo: 2026,
        pendingTextCount: 0,
        courts: [],
        publishedDecisions: 0,
      },
    ],
    readArrivals: async () => new Map(),
    readCensus: async () => new Map(),
    readYearCompleteness: async () => new Map(),
    readFacets: async (country) =>
      Result.ok({
        country: [{ value: country, count: 1 }],
        court: [],
        year: [],
      }),
    readCourts: async () => [],
  });

  if (Result.isError(coverage)) {
    throw coverage.error;
  }
  const [usa] = coverage.value.countries;
  expect(usa?.country).toBe("USA");
  expect(usa?.sources).toEqual([
    expect.objectContaining({
      adapterKey: IMPORT_SOURCE_KEYS.COURTLISTENER,
      edition: { type: "snapshot", snapshotDate: "2026-10-31" },
      health: { state: "snapshot" },
    }),
  ]);
});

test("placement states each kind of source row the same way on every page", () => {
  expect(
    caseLawSourcePlacement({
      adapterKey: ADAPTER_KEYS.CZ_NS,
      importSnapshotDate: null,
    }),
  ).toMatchObject({
    type: "placed",
    country: "CZE",
    edition: { type: "live" },
  });
  expect(
    caseLawSourcePlacement({
      adapterKey: IMPORT_SOURCE_KEYS.COURTLISTENER,
      importSnapshotDate: null,
    }),
  ).toEqual({ type: "import-pending" });
  expect(
    caseLawSourcePlacement({
      adapterKey: IMPORT_SOURCE_KEYS.COURTLISTENER,
      importSnapshotDate: "2026-10-31",
    }),
  ).toMatchObject({
    type: "placed",
    country: "USA",
    edition: { type: "snapshot", snapshotDate: "2026-10-31" },
  });
  // A country's second listing joins it once its first load has finished.
  expect(
    caseLawSourcePlacement({
      adapterKey: IMPORT_SOURCE_KEYS.SK_NSS_INDEX,
      importSnapshotDate: "2026-12-22",
    }),
  ).toMatchObject({
    type: "placed",
    country: "SVK",
    edition: { type: "snapshot", snapshotDate: "2026-12-22" },
  });
  expect(
    caseLawSourcePlacement({
      adapterKey: "cz-ostrava",
      importSnapshotDate: null,
    }),
  ).toEqual({ type: "unregistered" });
});

const syntheticSourceCourts = (
  namedCount: number,
  unnamedDecisions: number,
) => {
  const bound = LIMITS.caseLawCoverageSourceCourtsMax;
  const kept = Math.min(namedCount, bound);
  const omitted = Math.max(0, namedCount - bound);
  const courts = Array.from({ length: kept }, (_, index) => ({
    court: `Court ${String(index + 1).padStart(4, "0")}`,
    decisions: index === 0 ? 2 : 1,
  }));
  return {
    publishedDecisions: namedCount + 1 + unnamedDecisions,
    courts,
    courtNotStatedDecisions: unnamedDecisions,
    ...(omitted > 0
      ? { courtsOmitted: { courts: omitted, decisions: omitted } }
      : {}),
  };
};

test("coverageForQuery returns every court only for the requested country and preserves published sums across 1, 20, 21, 500 and over-bound courts", () => {
  const [czeTemplate, svkTemplate] =
    CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries;
  const [sourceTemplate] = czeTemplate.sources;
  const bound = LIMITS.caseLawCoverageSourceCourtsMax;
  const counts = [1, 20, 21, 500, bound + 5] as const;
  const buildSources = (prefix: string) =>
    counts.map((named) => ({
      ...sourceTemplate,
      adapterKey: `${prefix}-${named}`,
      ...syntheticSourceCourts(named, 3),
    }));
  const response = {
    ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
    countries: [
      { ...svkTemplate, country: "HUN" as const, sources: buildSources("hu") },
      { ...czeTemplate, country: "POL" as const, sources: buildSources("pl") },
    ],
    freshness: { status: "current" as const, ageSeconds: 0 },
  };

  const withoutCountry = v.parse(
    coverageResponseSchema,
    coverageForQuery(response, { sourceHealth: "schedule" }),
  );
  for (const country of withoutCountry.countries) {
    for (const source of country.sources) {
      expect(source.courts.length).toBeLessThanOrEqual(
        LIMITS.caseLawFacetLimit + 1,
      );
      expect(source.courtNotStatedDecisions).toBeUndefined();
      expect(source.courtsOmitted).toBeUndefined();
      expect(source.courts.reduce((sum, row) => sum + row.decisions, 0)).toBe(
        source.publishedDecisions,
      );
    }
  }

  const forPoland = v.parse(
    coverageResponseSchema,
    coverageForQuery(response, { sourceHealth: "schedule", country: "POL" }),
  );
  const pol = forPoland.countries.find(({ country }) => country === "POL");
  const hun = forPoland.countries.find(({ country }) => country === "HUN");
  expect(pol).toBeDefined();
  expect(hun).toBeDefined();
  for (const [index, named] of counts.entries()) {
    const askedSource = pol?.sources.at(index);
    expect(askedSource).toBeDefined();
    if (askedSource) {
      expect(askedSource.courts).toHaveLength(Math.min(named, bound));
      expect(askedSource.courts.every(({ court }) => court !== null)).toBe(
        true,
      );
      expect(askedSource.courtNotStatedDecisions).toBe(3);
      const omitted = Math.max(0, named - bound);
      expect(askedSource.courtsOmitted).toEqual(
        omitted > 0 ? { courts: omitted, decisions: omitted } : undefined,
      );
      const listed = askedSource.courts.reduce(
        (sum, row) => sum + row.decisions,
        0,
      );
      expect(
        listed +
          (askedSource.courtNotStatedDecisions ?? 0) +
          (askedSource.courtsOmitted?.decisions ?? 0),
      ).toBe(askedSource.publishedDecisions);
    }
    const unaskedSource = hun?.sources.at(index);
    expect(unaskedSource).toBeDefined();
    if (unaskedSource) {
      expect(unaskedSource.courts.length).toBeLessThanOrEqual(
        LIMITS.caseLawFacetLimit + 1,
      );
      expect(unaskedSource.courtNotStatedDecisions).toBeUndefined();
      expect(unaskedSource.courtsOmitted).toBeUndefined();
      expect(
        unaskedSource.courts.reduce((sum, row) => sum + row.decisions, 0),
      ).toBe(unaskedSource.publishedDecisions);
    }
  }
});

test("Czech and Slovak names unknown to the directory become courtNotStatedDecisions while Hungary and Poland keep stored names", () => {
  const [czeTemplate, svkTemplate] =
    CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries;
  const [sourceTemplate] = czeTemplate.sources;
  const response = {
    ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
    countries: [
      {
        ...czeTemplate,
        country: "CZE" as const,
        sources: [
          {
            ...sourceTemplate,
            adapterKey: "cz-regional",
            publishedDecisions: 1521,
            courtNotStatedDecisions: 2,
            courts: [
              { court: "Krajský soud v Brně", decisions: 1000 },
              { court: "(nezadán)", decisions: 500 },
              { court: "Neznámý soud 69", decisions: 12 },
              { court: "Okresní soud v Kocourově", decisions: 7 },
            ],
          },
        ],
      },
      {
        ...svkTemplate,
        country: "SVK" as const,
        sources: [
          {
            ...sourceTemplate,
            adapterKey: "sk-courts",
            publishedDecisions: 211,
            courtNotStatedDecisions: 0,
            courts: [
              { court: "Okresný súd Banská Bystrica", decisions: 200 },
              { court: "(nezadán)", decisions: 4 },
              { court: "Neznámý soud 69", decisions: 3 },
              { court: "Okresný súd Kocúrkovo", decisions: 4 },
            ],
          },
        ],
      },
      {
        ...svkTemplate,
        country: "HUN" as const,
        sources: [
          {
            ...sourceTemplate,
            adapterKey: "hu-courts",
            publishedDecisions: 15,
            courtNotStatedDecisions: 1,
            courts: [
              { court: "Fővárosi Törvényszék", decisions: 10 },
              { court: "Unlisted Hungarian Bench", decisions: 4 },
            ],
          },
        ],
      },
      {
        ...czeTemplate,
        country: "POL" as const,
        sources: [
          {
            ...sourceTemplate,
            adapterKey: "pl-courts",
            publishedDecisions: 23,
            courtNotStatedDecisions: 2,
            courts: [
              { court: "Sąd Rejonowy w Warszawie", decisions: 15 },
              { court: "Unlisted Polish Tribunal", decisions: 6 },
            ],
          },
        ],
      },
    ],
    freshness: { status: "current" as const, ageSeconds: 0 },
  };

  const czeAnswer = v.parse(
    coverageResponseSchema,
    coverageForQuery(response, { sourceHealth: "schedule", country: "CZE" }),
  );
  const czeSource = czeAnswer.countries
    .find(({ country }) => country === "CZE")
    ?.sources.at(0);
  expect(czeSource?.courts).toEqual([
    { court: "Krajský soud v Brně", decisions: 1000 },
  ]);
  expect(czeSource?.courtNotStatedDecisions).toBe(521);

  const svkAnswer = v.parse(
    coverageResponseSchema,
    coverageForQuery(response, { sourceHealth: "schedule", country: "SVK" }),
  );
  const svkSource = svkAnswer.countries
    .find(({ country }) => country === "SVK")
    ?.sources.at(0);
  expect(svkSource?.courts).toEqual([
    { court: "Okresný súd Banská Bystrica", decisions: 200 },
  ]);
  expect(svkSource?.courtNotStatedDecisions).toBe(11);

  const hunAnswer = v.parse(
    coverageResponseSchema,
    coverageForQuery(response, { sourceHealth: "schedule", country: "HUN" }),
  );
  const hunSource = hunAnswer.countries
    .find(({ country }) => country === "HUN")
    ?.sources.at(0);
  expect(hunSource?.courts).toEqual([
    { court: "Fővárosi Törvényszék", decisions: 10 },
    { court: "Unlisted Hungarian Bench", decisions: 4 },
  ]);
  expect(hunSource?.courtNotStatedDecisions).toBe(1);

  const polAnswer = v.parse(
    coverageResponseSchema,
    coverageForQuery(response, { sourceHealth: "schedule", country: "POL" }),
  );
  const polSource = polAnswer.countries
    .find(({ country }) => country === "POL")
    ?.sources.at(0);
  expect(polSource?.courts).toEqual([
    { court: "Sąd Rejonowy w Warszawie", decisions: 15 },
    { court: "Unlisted Polish Tribunal", decisions: 6 },
  ]);
  expect(polSource?.courtNotStatedDecisions).toBe(2);
});

test("v2 stored summaries stay within the legacy court cap for old servers and restore all courts for new readers", () => {
  const [country] = CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries;
  const [template] = country.sources;
  const bound = LIMITS.caseLawCoverageSourceCourtsMax;
  const snapshot = {
    ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
    countries: [
      {
        ...country,
        country: "POL" as const,
        sources: [
          {
            ...template,
            adapterKey: "pl-1-unnamed",
            ...syntheticSourceCourts(1, 2),
          },
          {
            ...template,
            adapterKey: "pl-500",
            ...syntheticSourceCourts(500, 4),
          },
          {
            ...template,
            adapterKey: "us-over",
            ...syntheticSourceCourts(bound + 5, 2),
          },
        ],
      },
    ],
  };
  const v2 = coverageForV2(snapshot);
  const legacyV2CourtsSchema = v.object({
    countries: v.array(
      v.object({
        sources: v.array(
          v.object({
            publishedDecisions: v.number(),
            courts: v.pipe(
              v.array(
                v.object({
                  court: v.nullable(boundedString(2048)),
                  decisions: v.number(),
                }),
              ),
              v.maxLength(LIMITS.caseLawFacetLimit + 1),
            ),
          }),
        ),
      }),
    ),
  });
  const legacyParsed = v.parse(legacyV2CourtsSchema, v2);
  for (const source of legacyParsed.countries.at(0)?.sources ?? []) {
    expect(source.courts.reduce((sum, row) => sum + row.decisions, 0)).toBe(
      source.publishedDecisions,
    );
  }
  expect(storedCoverageAnswerReadable(v2)).toBe(true);
  const restored = readStoredCaseLawCoverage({
    answer: v2,
    policyCurrent: true,
  });
  if ("message" in restored) {
    expect.unreachable(restored.message);
  }
  const [pl1Unnamed, pl500, usOver] =
    restored.answer.countries.at(0)?.sources ?? [];
  expect(pl1Unnamed?.courts).toEqual([{ court: "Court 0001", decisions: 2 }]);
  expect(pl1Unnamed?.courtNotStatedDecisions).toBe(2);
  expect(pl500?.courts).toHaveLength(500);
  expect(pl500?.courtNotStatedDecisions).toBe(4);
  expect(pl500?.courtsOmitted).toBeUndefined();
  expect(pl500 && "allCourts" in pl500).toBe(false);
  expect(usOver?.courts).toHaveLength(bound);
  expect(usOver?.courtNotStatedDecisions).toBe(2);
  expect(usOver?.courtsOmitted).toEqual({ courts: 5, decisions: 5 });
  const queried = coverageForQuery(
    { ...restored.answer, freshness: { status: "current", ageSeconds: 0 } },
    { sourceHealth: "schedule", country: "POL" },
  );
  if ("message" in queried) {
    expect.unreachable(queried.message);
  }
  expect(queried.countries.at(0)?.sources.at(0)?.courtNotStatedDecisions).toBe(
    2,
  );
});

type CourtRow = { court: string | null; decisions: number };

/**
 * The court list the previous release stores and serves: its statement ranks
 * every stored court, the blank one included, keeps the first twenty and sums
 * the others into one row without a name. Written out here on its own, so
 * the product cannot agree with itself.
 */
const previousReleaseCourts = (grouped: readonly CourtRow[]): CourtRow[] => {
  const ranked = grouped.toSorted(
    (left, right) =>
      right.decisions - left.decisions ||
      Number(left.court === null) - Number(right.court === null),
  );
  const kept = ranked.slice(0, 20).filter(({ court }) => court !== null);
  const unnamed = ranked
    .filter((row) => !kept.includes(row))
    .reduce((sum, row) => sum + row.decisions, 0);
  return [
    ...kept,
    ...(unnamed > 0 ? [{ court: null, decisions: unnamed }] : []),
  ].toSorted((left, right) => right.decisions - left.decisions);
};

/** What the current release's statement reads from the same stored rows. */
const currentReleaseCourts = (grouped: readonly CourtRow[]) => {
  const named = grouped.filter(({ court }) => court !== null);
  const total = (rows: readonly CourtRow[]) =>
    rows.reduce((sum, row) => sum + row.decisions, 0);
  const omitted = named.slice(LIMITS.caseLawCoverageSourceCourtsMax);
  return {
    publishedDecisions: total(grouped),
    courts: named.slice(0, LIMITS.caseLawCoverageSourceCourtsMax),
    courtNotStatedDecisions: total(
      grouped.filter(({ court }) => court === null),
    ),
    ...(omitted.length > 0
      ? { courtsOmitted: { courts: omitted.length, decisions: total(omitted) } }
      : {}),
  };
};

const slovakSummary = <TCourts extends object>(courts: TCourts) => {
  const [czeTemplate, svkTemplate] =
    CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries;
  return {
    ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
    countries: [
      {
        ...svkTemplate,
        sources: [
          { ...czeTemplate.sources[0], adapterKey: "sk-courts", ...courts },
        ],
      },
    ],
  };
};

/** The Slovak source of the public answer made from one stored summary. */
const slovakAnswer = (answer: unknown, country?: "SVK") => {
  const stored = readStoredCaseLawCoverage({ answer, policyCurrent: true });
  if ("message" in stored) {
    expect.unreachable(stored.message);
  }
  const served = v.parse(
    coverageResponseSchema,
    coverageForQuery(
      { ...stored.answer, freshness: { status: "current", ageSeconds: 0 } },
      { sourceHealth: "schedule", country },
    ),
  );
  return (
    served.countries.at(0)?.sources.at(0) ??
    expect.unreachable("Missing Slovak source")
  );
};

const SLOVAK_COURTS = directoryCourtIdentities("SVK")
  .slice(0, 74)
  .map(({ name }) => ({ court: name, decisions: 100 }));

const previousSummary = (grouped: readonly CourtRow[]) =>
  slovakSummary({
    publishedDecisions: grouped.reduce((sum, row) => sum + row.decisions, 0),
    courts: previousReleaseCourts(grouped),
  });
const currentSummary = (grouped: readonly CourtRow[]) =>
  coverageForV2(slovakSummary(currentReleaseCourts(grouped)));

test("a summary stored by the previous release keeps its cut and never states it as a court not stated", () => {
  expect(SLOVAK_COURTS).toHaveLength(74);
  const answer = previousSummary(SLOVAK_COURTS);
  for (const country of ["SVK", undefined] as const) {
    const source = slovakAnswer(answer, country);
    expect(source.courtNotStatedDecisions).toBeUndefined();
    expect(source.courtsOmitted).toBeUndefined();
    expect(source.courts).toHaveLength(21);
    expect(source.courts).toEqual([
      { court: null, decisions: 5400 },
      ...SLOVAK_COURTS.slice(0, 20),
    ]);
  }
});

test("a summary of the current release states the courts not stated, zero included", () => {
  for (const unnamed of [0, 7]) {
    const source = slovakAnswer(
      currentSummary([
        ...SLOVAK_COURTS,
        ...(unnamed > 0 ? [{ court: null, decisions: unnamed }] : []),
      ]),
      "SVK",
    );
    expect(source.courts).toEqual(SLOVAK_COURTS);
    expect(source.courtNotStatedDecisions).toBe(unnamed);
    expect(source.courtsOmitted).toBeUndefined();
  }
  // A short list says that it is complete as well.
  const short = slovakAnswer(currentSummary(SLOVAK_COURTS.slice(0, 3)), "SVK");
  expect(short.courts).toHaveLength(3);
  expect(short.courtNotStatedDecisions).toBe(0);
});

test("a previous server writing after a current one brings back its cut, until the next current refresh", () => {
  const grouped = [...SLOVAK_COURTS, { court: null, decisions: 7 }];
  const shapes = [
    currentSummary(grouped),
    previousSummary(grouped),
    currentSummary(grouped),
  ].map((answer) => {
    const source = slovakAnswer(answer, "SVK");
    return {
      courts: source.courts.length,
      cut: source.courts.find(({ court }) => court === null)?.decisions,
      notStated: source.courtNotStatedDecisions,
    };
  });
  expect(shapes).toEqual([
    { courts: 74, cut: undefined, notStated: 7 },
    { courts: 21, cut: 5407, notStated: undefined },
    { courts: 74, cut: undefined, notStated: 7 },
  ]);
});

test("the answer without a country and the list previous servers read equal the previous release's", () => {
  const named = (count: number, decisions: (index: number) => number) =>
    Array.from({ length: count }, (_, index) => ({
      court: `Court ${String(index).padStart(4, "0")}`,
      decisions: decisions(index),
    }));
  const shapes: Record<string, CourtRow[]> = {
    "no court": [],
    "only blank": [{ court: null, decisions: 9 }],
    "blank below twenty courts": [
      ...named(20, () => 5),
      { court: null, decisions: 1 },
    ],
    "blank among the twenty largest": [
      ...named(30, (index) => 100 - index),
      { court: null, decisions: 95 },
    ],
    "blank tied with the twentieth": [
      ...named(30, (index) => 100 - index),
      { court: null, decisions: 81 },
    ],
    "blank the largest of few": [
      ...named(3, () => 5),
      { court: null, decisions: 50 },
    ],
    "unknown name among the largest": [
      { court: "(nezadán)", decisions: 500 },
      ...named(30, (index) => 100 - index),
    ],
    // Equal counts stay in the order the database gave them.
    "ties in the database's order": named(30, () => 5).toReversed(),
    "over the bound": [
      ...named(LIMITS.caseLawCoverageSourceCourtsMax + 5, () => 2),
      { court: null, decisions: 3 },
    ],
  };
  // The previous release's stored court list, frozen: at most 21 rows.
  const previousReader = v.object({
    countries: v.array(
      v.object({
        sources: v.array(
          v.object({
            courts: v.pipe(
              v.array(
                v.object({
                  court: v.nullable(boundedString(2048)),
                  decisions: v.number(),
                }),
              ),
              v.maxLength(21),
            ),
          }),
        ),
      }),
    ),
  });
  for (const [shape, grouped] of Object.entries(shapes)) {
    const expected = previousReleaseCourts(grouped);
    const summary = currentSummary(grouped);
    const source = slovakAnswer(summary);
    expect({ shape, courts: source.courts }).toEqual({
      shape,
      courts: expected,
    });
    expect("courtNotStatedDecisions" in source).toBe(false);
    expect("courtsOmitted" in source).toBe(false);
    expect({
      shape,
      courts: v.parse(previousReader, summary).countries.at(0)?.sources.at(0)
        ?.courts,
    }).toEqual({ shape, courts: expected });
  }
});

test("decisions stored without a court stay unnamed, whoever publishes the source", () => {
  const authority = "Prezes Urzędu Ochrony Konkurencji i Konsumentów";
  const [country] = CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries;
  const [template] = country.sources;
  const appealCourt = { court: "Sąd Najwyższy", decisions: 40 };
  const ownDecisions = { court: authority, decisions: 5 };
  const stored = readStoredCaseLawCoverage({
    policyCurrent: true,
    answer: coverageForV2({
      ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      countries: [
        {
          ...country,
          country: "POL" as const,
          // An authority's register also files court rulings, so a blank name
          // there is no statement that the authority decided.
          sources: [ADAPTER_KEYS.PL_UOKIK, ADAPTER_KEYS.PL_COURTS].map(
            (adapterKey) => ({
              ...template,
              adapterKey,
              ...currentReleaseCourts([
                appealCourt,
                ownDecisions,
                { court: null, decisions: 2698 },
              ]),
            }),
          ),
        },
      ],
    }),
  });
  if ("message" in stored) {
    expect.unreachable(stored.message);
  }
  const answered = v
    .parse(
      coverageResponseSchema,
      coverageForQuery(
        { ...stored.answer, freshness: { status: "current", ageSeconds: 0 } },
        { sourceHealth: "schedule", country: "POL" },
      ),
    )
    .countries.flatMap(({ sources }) => sources);
  expect(answered).toHaveLength(2);
  for (const source of answered) {
    expect(source.courts).toEqual([appealCourt, ownDecisions]);
    expect(source.courtNotStatedDecisions).toBe(2698);
    expect(source.publishedDecisions).toBe(2743);
  }
});

test("an unavailable coverage answer is never cached publicly", async () => {
  const readSpy = spyOn(
    coverageModule,
    "readCaseLawCoverageHandler",
  ).mockResolvedValue({ message: "Coverage is unavailable" });
  await using server = serveForTest(
    createHttpApp({
      routes: publicCaseLawRoute,
      middleware: [responseCachePolicy, errorBoundary],
    }),
  );
  try {
    for (const path of ["/case/coverage", "/case/coverage?country=SVK"]) {
      const response = await server.fetch(
        new Request(`http://localhost${path}`),
      );
      expect(response.headers.get("Cache-Control")).toBe(PRIVATE_CACHE_CONTROL);
      expect(await response.text()).toContain("Coverage is unavailable");
    }
  } finally {
    readSpy.mockRestore();
  }
});

test("GET /case/coverage validates country, keeps edge caching headers, and keys cached answers by country", async () => {
  const [czeTemplate, svkTemplate] =
    CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries;
  const [sourceTemplate] = czeTemplate.sources;
  const slovakCourts = directoryCourtIdentities("SVK").map(({ name }, i) => ({
    court: name,
    decisions: i === 0 ? 2 : 1,
  }));
  const fixture = {
    ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
    countries: [
      {
        ...svkTemplate,
        country: "SVK" as const,
        sources: [
          {
            ...sourceTemplate,
            adapterKey: "sk-courts",
            publishedDecisions: slovakCourts.length + 1 + 2,
            courts: slovakCourts,
            courtNotStatedDecisions: 2,
          },
        ],
      },
      {
        ...czeTemplate,
        country: "POL" as const,
        sources: [
          {
            ...sourceTemplate,
            adapterKey: "pl-courts",
            ...syntheticSourceCourts(434, 3),
          },
        ],
      },
    ],
    freshness: { status: "current" as const, ageSeconds: 0 },
  };
  const readSpy = spyOn(
    coverageModule,
    "readCaseLawCoverageHandler",
  ).mockResolvedValue(fixture);
  await using server = serveForTest(
    createHttpApp({
      routes: publicCaseLawRoute,
      middleware: [responseCachePolicy, errorBoundary],
    }),
  );
  try {
    // Edge HTTP cache keyed by request URL (method + path + query string).
    const edgeCache = new Map<
      string,
      { status: number; body: string; cacheControl: string }
    >();
    const fetchThroughEdge = async (path: string) => {
      const url = `http://localhost${path}`;
      const key = `GET ${url}`;
      const cached = edgeCache.get(key);
      if (cached !== undefined) {
        return { ...cached, fromCache: true };
      }
      const response = await server.fetch(new Request(url));
      const body = await response.text();
      const cacheControl = response.headers.get("Cache-Control") ?? "";
      const entry = { status: response.status, body, cacheControl };
      if (response.status === 200 && cacheControl.startsWith("public,")) {
        edgeCache.set(key, entry);
      }
      return { ...entry, fromCache: false };
    };

    const allDefault = await fetchThroughEdge("/case/coverage");
    const svkFirst = await fetchThroughEdge("/case/coverage?country=svk");
    const polFirst = await fetchThroughEdge("/case/coverage?country=POL");
    const svkCached = await fetchThroughEdge("/case/coverage?country=svk");

    expect(allDefault.status).toBe(200);
    expect(allDefault.cacheControl).toBe(
      "public, max-age=900, stale-while-revalidate=3600",
    );
    expect(svkFirst.status).toBe(200);
    expect(svkFirst.cacheControl).toBe(
      "public, max-age=900, stale-while-revalidate=3600",
    );
    expect(polFirst.status).toBe(200);
    expect(polFirst.cacheControl).toBe(
      "public, max-age=900, stale-while-revalidate=3600",
    );
    expect(svkCached.fromCache).toBe(true);
    expect(edgeCache.size).toBe(3);

    const parsedDefault = v.parse(
      coverageResponseSchema,
      JSON.parse(allDefault.body),
    );
    const parsedSvk = v.parse(
      coverageResponseSchema,
      JSON.parse(svkFirst.body),
    );
    const parsedPol = v.parse(
      coverageResponseSchema,
      JSON.parse(polFirst.body),
    );

    const sourceOf = (
      payload: v.InferOutput<typeof coverageResponseSchema>,
      code: string,
    ) =>
      payload.countries.find(({ country }) => country === code)?.sources.at(0);

    // Each cache entry serves only its own country's full list.
    // The unnamed decisions rank among the twenty largest here, so a shortened
    // list names nineteen courts beside them.
    expect(sourceOf(parsedDefault, "SVK")?.courts).toHaveLength(
      LIMITS.caseLawFacetLimit,
    );
    expect(sourceOf(parsedDefault, "POL")?.courts).toHaveLength(
      LIMITS.caseLawFacetLimit,
    );
    expect(sourceOf(parsedSvk, "SVK")?.courts).toHaveLength(
      slovakCourts.length,
    );
    expect(sourceOf(parsedSvk, "SVK")?.courtNotStatedDecisions).toBe(2);
    expect(sourceOf(parsedSvk, "POL")?.courts).toHaveLength(
      LIMITS.caseLawFacetLimit,
    );
    expect(sourceOf(parsedPol, "POL")?.courts).toHaveLength(434);
    expect(sourceOf(parsedPol, "POL")?.courtNotStatedDecisions).toBe(3);
    expect(sourceOf(parsedPol, "SVK")?.courts).toHaveLength(
      LIMITS.caseLawFacetLimit,
    );

    // Unknown and unreadable codes match the other public law routes and are never cached.
    const unreadable = await fetchThroughEdge("/case/coverage?country=XAA");
    expect(unreadable.status).toBe(400);
    expect(unreadable.cacheControl).toBe(PRIVATE_CACHE_CONTROL);
    expect(unreadable.body).not.toContain("Court 0001");

    const emptyCode = await fetchThroughEdge("/case/coverage?country=");
    expect(emptyCode.status).toBe(400);
    expect(emptyCode.cacheControl).toBe(PRIVATE_CACHE_CONTROL);
    expect(emptyCode.body).not.toContain("Court 0001");

    const uncovered = await fetchThroughEdge("/case/coverage?country=DEU");
    expect(uncovered.status).toBe(404);
    expect(uncovered.cacheControl).toBe(PRIVATE_CACHE_CONTROL);
    expect(uncovered.body).not.toContain("Court 0001");

    // An announced country without public decisions answers as the other routes do.
    const pending = await fetchThroughEdge("/case/coverage?country=AUT");
    expect(pending.status).toBe(PUBLIC_COUNTRY_UNAVAILABLE_STATUS);
    expect(pending.cacheControl).toBe(PRIVATE_CACHE_CONTROL);
    expect(JSON.parse(pending.body)).toEqual(
      publicCountryUnavailable("AUT", {
        domain: "caseLaw",
        surface: "search",
      }),
    );
    expect(edgeCache.size).toBe(3);
  } finally {
    readSpy.mockRestore();
  }
});
