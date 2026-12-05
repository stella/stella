import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { isPublicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import {
  type CaseLawCoveragePart,
  readCaseLawCoverageHandler,
} from "@/api/handlers/case-law/decisions/coverage";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { unmeasuredSourceCensus } from "@/api/lib/case-law/completeness-census";
import { CASE_LAW_COVERAGE_PARTS } from "@/api/lib/case-law/coverage-parts";
import {
  assembleCoverageWithTestReaders,
  type TestCoverageAssembly as Assembly,
} from "@/api/tests/helpers/case-law-coverage-readers";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const readFailure = new TypeError("read failed");

/** Readers that all answer, for one admitted CZE source. */
const answeringReaders = (): Assembly => ({
  readProvisionProcessing: async () => [],
  load: {
    excludedSourceIds: [],
    now: new Date("2026-10-25T12:00:00.000Z"),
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
        lastEventAt: null,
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
    readYearCompleteness: async () => new Map(),
    readFacets: async (country) =>
      Result.ok({
        country: [{ value: country, count: 3 }],
        court: [],
        year: [],
      }),
    readCourts: async () => [],
  },
});

/** The same readers with exactly one part failing. */
const failing = (part: CaseLawCoveragePart): Assembly => {
  const readers = answeringReaders();
  switch (part) {
    case "arrivals":
      return {
        ...readers,
        load: {
          ...readers.load,
          readArrivals: async () => ({ status: "unavailable" as const }),
        },
      };
    case "publisher-census":
      return {
        ...readers,
        load: {
          ...readers.load,
          readCensus: async () => await Promise.reject(readFailure),
        },
      };
    case "slice-completeness":
      return {
        ...readers,
        load: {
          ...readers.load,
          readYearCompleteness: async () => await Promise.reject(readFailure),
        },
      };
    case "facets":
      return {
        ...readers,
        load: {
          ...readers.load,
          readFacets: async () => Result.err({ message: "index unavailable" }),
        },
      };
    case "courts":
      return {
        ...readers,
        load: {
          ...readers.load,
          readCourts: async () => await Promise.reject(readFailure),
        },
      };
    case "provision-processing":
      return {
        ...readers,
        readProvisionProcessing: async () => await Promise.reject(readFailure),
      };
    default:
      return part satisfies never;
  }
};

const PARTS = CASE_LAW_COVERAGE_PARTS;

describe("coverage summary publication eligibility", () => {
  test.each([false, true])(
    "the stored coverage answer respects the publication basis %s",
    async (pilot) => {
      const readers = answeringReaders();
      const computation = await assembleCoverageWithTestReaders({
        ...readers,
        load: {
          ...readers.load,
          readSources: async () =>
            (await readers.load.readSources()).map((source) => ({
              ...source,
              adapterKey: ADAPTER_KEYS.CZ_US,
            })),
          readCensus: async (sources) =>
            new Map(
              sources.map(({ id }) => [
                String(id),
                {
                  ...unmeasuredSourceCensus(ADAPTER_KEYS.CZ_US),
                  verdict: "complete",
                  publisher: 0,
                },
              ]),
            ),
          readYearCompleteness: async (sources) =>
            new Map(
              sources.map(({ id }) => [
                String(id),
                {
                  type: "reconciled" as const,
                  summary: {
                    missing: 0,
                    shortSlices: 0,
                    unlistedSlices: pilot ? 1 : 0,
                  },
                  ...(pilot ? { basis: "publication-month" as const } : {}),
                  years: pilot
                    ? [
                        {
                          year: 2026,
                          type: "unlisted" as const,
                          missing: 0,
                          shortSlices: 0,
                          unlistedSlices: 1,
                          cannotFitSlices: 1,
                        },
                      ]
                    : [{ year: 2026, type: "complete" as const }],
                },
              ]),
            ),
        },
      });
      if ("message" in computation.answer) {
        panic("Expected computed coverage");
      }
      const measurement = computation.answer.countries.at(0)?.sources.at(0)
        ?.publisherCensus.measurement;
      expect(measurement?.verdict).toBe(pilot ? "unmeasured" : "complete");
      const summary = { answer: computation.answer, policyCurrent: true };
      const readDb = asTestRaw<CaseLawPublicReadDb>(
        async (read: Parameters<CaseLawPublicReadDb>[0]) =>
          await read(
            asTestRaw<CaseLawPublicReadTransaction>({
              execute: async () => [{ summary }],
            }),
          ),
      );
      const answer = await readCaseLawCoverageHandler(readDb, readers.load.now);
      if ("message" in answer) {
        panic("Expected the stored coverage answer");
      }
      const gaps = answer.countries.at(0)?.sources.at(0)?.knownGaps;
      expect(gaps).toMatchObject(
        pilot
          ? {
              type: "reconciled",
              basis: "publication-month",
              years: [{ cannotFitSlices: 1 }],
            }
          : {
              type: "not_reconciled",
              reason: "Publication-range coverage has not been measured yet.",
            },
      );
    },
  );

  test("a complete answer can replace the stored summary", async () => {
    const computation =
      await assembleCoverageWithTestReaders(answeringReaders());

    expect(computation.complete).toBe(true);
    if ("message" in computation.answer) {
      panic("The readers must produce a coverage answer");
    }
    expect(computation.answer.unreadParts).toEqual([]);
    expect(computation.answer.countries.at(0)?.unreadParts).toEqual([]);
  });

  for (const { storedTotal, storedTotalAsOf, storedDecisions } of [
    { storedTotal: 0, storedTotalAsOf: null, storedDecisions: null },
    {
      storedTotal: 0,
      storedTotalAsOf: new Date("2026-10-25T10:00:00.000Z"),
      storedDecisions: 0,
    },
    {
      storedTotal: 7,
      storedTotalAsOf: new Date("2026-10-25T10:00:00.000Z"),
      storedDecisions: 7,
    },
  ]) {
    test(`stored count ${storedTotal} observed ${storedTotalAsOf?.toISOString() ?? "never"} is published as ${String(storedDecisions)}`, async () => {
      const readers = answeringReaders();
      const sources = await readers.load.readSources();
      const computation = await assembleCoverageWithTestReaders({
        ...readers,
        load: {
          ...readers.load,
          readSources: async () =>
            sources.map((source) => ({
              ...source,
              storedTotal,
              storedTotalAsOf,
            })),
        },
      });

      expect(computation.complete).toBe(true);
      if ("message" in computation.answer) {
        panic("The source must produce a coverage answer");
      }
      expect(
        computation.answer.countries.at(0)?.sources.at(0)?.storedDecisions,
      ).toBe(storedDecisions);
    });
  }

  for (const part of PARTS) {
    test(`an answer without ${part} is partial and names it on the country`, async () => {
      const computation = await assembleCoverageWithTestReaders(failing(part));

      expect(computation.complete).toBe(false);
      if ("message" in computation.answer) {
        panic("A missing part must leave the rest of the answer");
      }
      expect(computation.answer.unreadParts).toEqual([part]);
      expect(
        computation.answer.countries.map(({ unreadParts }) => unreadParts),
      ).toEqual([[part]]);
    });
  }

  test("parts read once for every country are named on each country", async () => {
    const readers = answeringReaders();
    const [source] = await readers.load.readSources();
    if (source === undefined) {
      panic("The readers must name a source");
    }
    const computation = await assembleCoverageWithTestReaders({
      readProvisionProcessing: async () => await Promise.reject(readFailure),
      load: {
        ...readers.load,
        readSources: async () => [
          source,
          {
            ...source,
            id: createSafeId<"caseLawSource">(),
            adapterKey: ADAPTER_KEYS.SK_US,
          },
        ],
        readArrivals: async () => ({ status: "unavailable" as const }),
        readCourts: async () => await Promise.reject(readFailure),
      },
    });

    if ("message" in computation.answer) {
      panic("Unread parts must leave the rest of the answer");
    }
    expect(computation.answer.unreadParts).toEqual([
      "arrivals",
      "courts",
      "provision-processing",
    ]);
    // Only an admitted country reads courts; every country lacks the shared parts.
    expect(
      computation.answer.countries.map(({ country, unreadParts }) => [
        country,
        unreadParts,
      ]),
    ).toEqual(
      (["CZE", "SVK"] as const).map((country) => [
        country,
        isPublicCaseLawCountry(country)
          ? ["arrivals", "courts", "provision-processing"]
          : ["arrivals", "provision-processing"],
      ]),
    );
  });

  test("an unavailable answer cannot replace the stored summary", async () => {
    const readers = answeringReaders();
    const computation = await assembleCoverageWithTestReaders({
      ...readers,
      load: {
        ...readers.load,
        readSources: async () => await Promise.reject(readFailure),
      },
    });

    expect(computation.answer).toEqual({ message: "Coverage is unavailable" });
    expect(computation.complete).toBe(false);
  });
});

describe("publisher census remains independent of the gap ledger", () => {
  test.each([true, false])(
    "a cached ledger failure retains its reason with census observations present=%s",
    async (measured) => {
      const readers = answeringReaders();
      const years = measured
        ? [
            {
              year: 2026,
              basis: "publication" as const,
              slices: 1,
              publisher: 4,
              stored: 4,
              withText: 4,
            },
          ]
        : [];
      const { answer, complete } = await assembleCoverageWithTestReaders({
        ...readers,
        load: {
          ...readers.load,
          readSources: async () =>
            (await readers.load.readSources()).map((source) => ({
              ...source,
              adapterKey: ADAPTER_KEYS.CZ_US,
            })),
          readYearCompleteness: async () => await Promise.reject(readFailure),
          readCensus: async (sources) =>
            measured
              ? new Map(
                  sources.map(({ id }) => [
                    String(id),
                    {
                      ...unmeasuredSourceCensus(ADAPTER_KEYS.CZ_US),
                      verdict: "complete",
                      years,
                      measuredSlices: 1,
                      expectedSlices: 1,
                      publisher: 4,
                      stored: 4,
                      withText: 4,
                      observedAt: readers.load.now.toISOString(),
                    },
                  ]),
                )
              : new Map(),
        },
      });
      expect(complete).toBe(false);
      const readDb = asTestRaw<CaseLawPublicReadDb>(
        async (read: Parameters<CaseLawPublicReadDb>[0]) =>
          await read(
            asTestRaw<CaseLawPublicReadTransaction>({
              execute: async () => [
                { summary: { answer, policyCurrent: true } },
              ],
            }),
          ),
      );
      const restored = await readCaseLawCoverageHandler(
        readDb,
        readers.load.now,
      );
      if ("message" in restored) {
        panic("Expected cached coverage");
      }
      expect(
        restored.countries.find(({ sources }) =>
          sources.some(({ adapterKey }) => adapterKey === ADAPTER_KEYS.CZ_US),
        ),
      ).toMatchObject({
        censusVerdict: "unmeasured",
        sources: [
          {
            knownGaps: {
              type: "not_reconciled",
              reason: "Slice completeness could not be read.",
            },
            publisherCensus: {
              type: "unknown",
              measurement: {
                verdict: "unmeasured",
                measuredSlices: measured ? 1 : 0,
                publisher: measured ? 4 : null,
                stored: measured ? 4 : 0,
                years,
              },
            },
          },
        ],
      });
    },
  );

  test.each([
    { adapterKey: ADAPTER_KEYS.CZ_NS, basis: "decision", slice: "2026" },
    {
      adapterKey: ADAPTER_KEYS.CZ_US,
      basis: "publication",
      slice: "0000pub:2026-09",
    },
  ])(
    "labels census years in cached $basis coverage",
    async ({ adapterKey, basis, slice }) => {
      const readers = answeringReaders();
      const { answer } = await assembleCoverageWithTestReaders(readers);
      if ("message" in answer) {
        panic("Expected a coverage answer");
      }
      const stored = {
        policyCurrent: true,
        answer: {
          ...answer,
          countries: answer.countries.map((country) => ({
            ...country,
            sources: country.sources.map((source) => ({
              ...source,
              adapterKey,
              knownGaps: {
                type: "reconciled",
                ...(basis === "publication"
                  ? { basis: "publication-month" }
                  : {}),
                summary: { missing: 0, shortSlices: 0, unlistedSlices: 0 },
                years: [],
              },
              publisherCensus: {
                ...source.publisherCensus,
                measurement: {
                  ...source.publisherCensus.measurement,
                  years: [
                    {
                      year: 2026,
                      slices: 1,
                      publisher: 1,
                      stored: 0,
                      withText: 0,
                    },
                  ],
                  worstSlices: [
                    {
                      slice,
                      year: 2026,
                      outcome: "publisher-count",
                      publisher: 1,
                      stored: 0,
                      withText: 0,
                      observedAt: "2026-10-25T12:00:00Z",
                      evidenceRef: "fixture",
                    },
                  ],
                },
              },
            })),
          })),
        },
      };
      const readDb = asTestRaw<CaseLawPublicReadDb>(
        async (read: Parameters<CaseLawPublicReadDb>[0]) =>
          await read(
            asTestRaw<CaseLawPublicReadTransaction>({
              execute: async () => [{ summary: stored }],
            }),
          ),
      );
      const restored = await readCaseLawCoverageHandler(
        readDb,
        readers.load.now,
      );
      if ("message" in restored) {
        panic("Expected cached coverage");
      }
      expect(
        restored.countries.at(0)?.sources.at(0)?.publisherCensus.measurement,
      ).toMatchObject({
        years: [{ year: 2026, basis }],
        worstSlices: [
          { slice: basis === "publication" ? "2026-09" : "2026", basis },
        ],
      });
    },
  );

  for (const { type, verdict, shortSlices, stored } of [
    { type: "unknown", verdict: "unmeasured", shortSlices: 0, stored: 0 },
    { type: "none-recorded", verdict: "complete", shortSlices: 0, stored: 10 },
    { type: "known", verdict: "incomplete", shortSlices: 1, stored: 8 },
  ] as const) {
    test(type, async () => {
      const readers = answeringReaders();
      const computation = await assembleCoverageWithTestReaders({
        ...readers,
        load: {
          ...readers.load,
          readYearCompleteness: async (sources) =>
            new Map(
              sources.map((source) => [
                String(source.id),
                {
                  type: "reconciled" as const,
                  summary: { missing: 2, shortSlices: 1, unlistedSlices: 0 },
                  years: [
                    {
                      year: 2024,
                      type: "gaps" as const,
                      missing: 2,
                      shortSlices: 1,
                    },
                  ],
                },
              ]),
            ),
          readCensus: async (sources) =>
            new Map(
              sources.map((source) => [
                String(source.id),
                {
                  ...unmeasuredSourceCensus(ADAPTER_KEYS.CZ_NS),
                  verdict,
                  shortSlices,
                  stored,
                  withText: stored,
                  publisher: type === "unknown" ? null : 10,
                },
              ]),
            ),
        },
      });
      if ("message" in computation.answer) {
        panic("Expected a coverage answer");
      }
      const coverageSource = computation.answer.countries
        .flatMap((country) => country.sources)
        .find((source) => source.adapterKey === ADAPTER_KEYS.CZ_NS);
      expect(coverageSource?.publisherCensus.type).toBe(type);
      expect(coverageSource?.knownGaps).toEqual({
        type: "reconciled",
        summary: { missing: 2, shortSlices: 1, unlistedSlices: 0 },
        years: [{ year: 2024, type: "gaps", missing: 2, shortSlices: 1 }],
      });
      expect(computation.complete).toBe(true);
    });
  }
});
