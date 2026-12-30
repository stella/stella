import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";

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
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { boundedString } from "@/api/lib/search/response-text-bounds";
import { CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE } from "@/api/tests/helpers/case-law-coverage-fixture";
import { loadCoverageWithTestReaders } from "@/api/tests/helpers/case-law-coverage-readers";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";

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
