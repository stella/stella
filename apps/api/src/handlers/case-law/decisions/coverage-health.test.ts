import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import type { PublisherTotalDeclaration } from "@stll/case-law-ingestion-core/adapter-manifest";
import { assertProperty } from "@stll/property-testing";
import { DAY_IN_MS } from "@stll/time";

import { SOURCE_TOTAL_ORIGIN } from "@/api/db/schema";
import {
  CASE_LAW_COMPLETENESS_REASON,
  CASE_LAW_COVERAGE_HEALTH,
  CASE_LAW_TOTAL_REPORTER,
  caseLawCountryCompleteness,
  caseLawCountryFreshness,
  type CaseLawCountryHealth,
  caseLawIngestionRun,
  caseLawPublishedTotalReadOf,
  type CaseLawSourceCompleteness,
  caseLawSourceCompleteness,
  caseLawSourceHealth,
  COVERAGE_CURRENT_WITHIN_MS,
  COVERAGE_DELAYED_WITHIN_MS,
  COVERAGE_INGESTION_SILENT_AFTER_MS,
  COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS,
  COVERAGE_STORED_TOTAL_FRESH_WITHIN_MS,
} from "@/api/handlers/case-law/decisions/coverage-health";
import {
  ADAPTER_PARK_ATTEMPT_INTERVAL_MS,
  ADAPTER_PARK_MIN_CYCLES,
  ADAPTER_PARK_MIN_DURATION_MS,
} from "@/api/handlers/case-law/ingestion/adapter-park";

const NOW = new Date("2026-09-19T12:00:00.000Z");
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const LIVE = { type: "live" } as const;
const SNAPSHOT = { type: "snapshot", snapshotDate: "2025-03-06" } as const;

/** A source with no failing run: the timed states alone. */
const sourceState = (
  read: Omit<Parameters<typeof caseLawSourceHealth>[0], "failureRun">,
) => caseLawSourceHealth({ ...read, failureRun: null }).state;

describe("source health", () => {
  test("a source that synced on time is current however little it found", () => {
    expect(
      sourceState({
        edition: LIVE,
        enabled: true,
        lastSyncAt: ago(0),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.CURRENT);
  });

  test("the current window includes its own boundary and excludes the next millisecond", () => {
    expect(
      sourceState({
        edition: LIVE,
        enabled: true,
        lastSyncAt: ago(COVERAGE_CURRENT_WITHIN_MS),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.CURRENT);
    expect(
      sourceState({
        edition: LIVE,
        enabled: true,
        lastSyncAt: ago(COVERAGE_CURRENT_WITHIN_MS + 1),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DELAYED);
  });

  test("the delayed window includes its own boundary and stalls past it", () => {
    expect(
      sourceState({
        edition: LIVE,
        enabled: true,
        lastSyncAt: ago(COVERAGE_DELAYED_WITHIN_MS),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DELAYED);
    expect(
      sourceState({
        edition: LIVE,
        enabled: true,
        lastSyncAt: ago(COVERAGE_DELAYED_WITHIN_MS + 1),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.STALLED);
  });

  test("a disabled source reads as disabled whatever its last sync says", () => {
    expect(
      sourceState({
        edition: LIVE,
        enabled: false,
        lastSyncAt: ago(COVERAGE_DELAYED_WITHIN_MS * 10),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DISABLED);
    expect(
      sourceState({
        edition: LIVE,
        enabled: false,
        lastSyncAt: NOW,
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DISABLED);
  });

  // A fixed release cannot fall behind a publisher that adds nothing to it,
  // and cannot be current either: its date is the answer, whatever the runs.
  test("a snapshot source reads as a snapshot however recently it ran", () => {
    for (const lastSyncAt of [
      null,
      ago(0),
      ago(COVERAGE_DELAYED_WITHIN_MS * 10),
    ]) {
      expect(
        sourceState({
          edition: SNAPSHOT,
          enabled: true,
          lastSyncAt,
          now: NOW,
        }),
      ).toBe(CASE_LAW_COVERAGE_HEALTH.SNAPSHOT);
    }
    expect(
      sourceState({
        edition: SNAPSHOT,
        enabled: false,
        lastSyncAt: ago(0),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DISABLED);
  });

  test("a source that has never synced is unknown, not stalled", () => {
    expect(
      sourceState({
        edition: LIVE,
        enabled: true,
        lastSyncAt: null,
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.UNKNOWN);
  });

  test("a sync stamped ahead of now reads as current rather than as a negative age", () => {
    expect(
      sourceState({
        edition: LIVE,
        enabled: true,
        lastSyncAt: new Date(NOW.getTime() + COVERAGE_DELAYED_WITHIN_MS),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.CURRENT);
  });
});

type CountrySourceSpec =
  | { state: "live"; ageMs: number; decisions: number }
  | { state: "never-run"; decisions: number }
  | { state: "disabled"; ageMs: number; decisions: number }
  | { state: "snapshot"; ageMs: number; decisions: number };

/** A source as the coverage page and the badge hand it to the country rule. */
const countrySource = (spec: CountrySourceSpec) => {
  const lastSyncAt = spec.state === "never-run" ? null : ago(spec.ageMs);
  return {
    health: caseLawSourceHealth({
      edition: spec.state === "snapshot" ? SNAPSHOT : LIVE,
      enabled: spec.state !== "disabled",
      failureRun: null,
      lastSyncAt,
      now: NOW,
    }),
    lastSyncAt: lastSyncAt?.toISOString() ?? null,
    publishedDecisions: spec.decisions,
  };
};

const countryOf = (specs: readonly CountrySourceSpec[]) =>
  caseLawCountryFreshness(specs.map(countrySource), NOW);

const live = (days: number, decisions: number): CountrySourceSpec => ({
  state: "live",
  ageMs: days * DAY_IN_MS,
  decisions,
});

/** Five main courts and one small collection of older decisions. */
const mainCourtsWith = (mainDays: number, collection: CountrySourceSpec) => [
  live(mainDays, 465_000),
  live(mainDays, 164_000),
  live(mainDays, 105_000),
  live(mainDays, 85_000),
  live(mainDays, 10_000),
  collection,
];

describe("country health", () => {
  test("a minor source that stopped syncing is not the country's headline", () => {
    // Every main court synced four days ago; the collection ten days ago.
    expect(countryOf(mainCourtsWith(4, live(10, 4000)))).toEqual({
      health: CASE_LAW_COVERAGE_HEALTH.DELAYED,
      syncedAt: ago(4 * DAY_IN_MS).toISOString(),
    });
    expect(countryOf(mainCourtsWith(0.5, live(30, 4000)))).toEqual({
      health: CASE_LAW_COVERAGE_HEALTH.CURRENT,
      syncedAt: ago(0.5 * DAY_IN_MS).toISOString(),
    });
  });

  test("a country is stalled only when most of its decisions are", () => {
    expect(countryOf([live(9, 600), live(0, 400)]).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.STALLED,
    );
    expect(countryOf([live(9, 400), live(0, 600)]).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.DELAYED,
    );
    // Exactly half is not a majority.
    expect(countryOf([live(9, 500), live(0, 500)]).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.DELAYED,
    );
  });

  test("a country is current while at most a tenth of its decisions lag", () => {
    expect(countryOf([live(3, 100), live(0, 900)]).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.CURRENT,
    );
    expect(countryOf([live(3, 101), live(0, 899)]).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.DELAYED,
    );
  });

  test("sources that hold nothing yet each count once", () => {
    expect(countryOf([live(9, 0), live(0, 0)]).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.DELAYED,
    );
    expect(countryOf([live(9, 0), live(9, 0), live(0, 0)]).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.STALLED,
    );
    // Once any source holds decisions, an empty one weighs nothing.
    expect(countryOf([live(9, 0), live(0, 1)]).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.CURRENT,
    );
  });

  test("a disabled source does not outrank a working one", () => {
    expect(
      countryOf([
        { state: "disabled", ageMs: 30 * DAY_IN_MS, decisions: 9000 },
        live(0, 10),
      ]).health,
    ).toBe(CASE_LAW_COVERAGE_HEALTH.CURRENT);
  });

  test("a country whose every source is switched off reads as disabled", () => {
    expect(
      countryOf([
        { state: "disabled", ageMs: 0, decisions: 10 },
        { state: "disabled", ageMs: 0, decisions: 10 },
      ]),
    ).toEqual({ health: CASE_LAW_COVERAGE_HEALTH.DISABLED, syncedAt: null });
  });

  test("a snapshot yields to a live sibling and speaks only for itself", () => {
    const snapshot = {
      state: "snapshot",
      ageMs: 0,
      decisions: 9000,
    } as const satisfies CountrySourceSpec;
    expect(countryOf([snapshot, live(0, 10)]).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.CURRENT,
    );
    expect(countryOf([live(9, 10), snapshot]).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.STALLED,
    );
    expect(
      countryOf([{ state: "disabled", ageMs: 0, decisions: 10 }, snapshot]),
    ).toEqual({ health: CASE_LAW_COVERAGE_HEALTH.SNAPSHOT, syncedAt: null });
  });

  test("a country with no sources is unknown", () => {
    expect(countryOf([])).toEqual({
      health: CASE_LAW_COVERAGE_HEALTH.UNKNOWN,
      syncedAt: null,
    });
  });

  test("a source that has never run does not speak for those that have", () => {
    const neverRun = {
      state: "never-run",
      decisions: 9000,
    } as const satisfies CountrySourceSpec;
    for (const sibling of [live(0, 10), live(3, 10), live(9, 10)]) {
      const alone = countryOf([sibling]);
      expect(countryOf([sibling, neverRun])).toEqual(alone);
      expect(countryOf([neverRun, sibling])).toEqual(alone);
    }
  });

  test("a country reads as never run only when none of its running sources has", () => {
    expect(
      countryOf([
        { state: "never-run", decisions: 0 },
        { state: "disabled", ageMs: 0, decisions: 10 },
        { state: "never-run", decisions: 10 },
      ]),
    ).toEqual({ health: CASE_LAW_COVERAGE_HEALTH.UNKNOWN, syncedAt: null });
  });
});

const COUNTRY_SEVERITY = {
  current: 0,
  delayed: 1,
  stalled: 2,
} as const;

const timedSeverity = (health: CaseLawCountryHealth) => {
  switch (health) {
    case CASE_LAW_COVERAGE_HEALTH.CURRENT:
    case CASE_LAW_COVERAGE_HEALTH.DELAYED:
    case CASE_LAW_COVERAGE_HEALTH.STALLED:
      return COUNTRY_SEVERITY[health];
    case CASE_LAW_COVERAGE_HEALTH.DISABLED:
    case CASE_LAW_COVERAGE_HEALTH.SNAPSHOT:
    case CASE_LAW_COVERAGE_HEALTH.UNKNOWN:
      return panic(`A country with a synced source reads ${health}`);
    default:
      health satisfies never;
      return panic("Unhandled case-law coverage health");
  }
};

const ageArbitrary = fc.integer({ min: 0, max: 20 * DAY_IN_MS });
const decisionsArbitrary = fc.integer({ min: 0, max: 1_000_000 });
const liveArbitrary = fc.record({
  state: fc.constant("live" as const),
  ageMs: ageArbitrary,
  decisions: decisionsArbitrary,
});
const sourceSpecArbitrary: fc.Arbitrary<CountrySourceSpec> = fc.oneof(
  { weight: 4, arbitrary: liveArbitrary },
  {
    weight: 1,
    arbitrary: fc.record({
      state: fc.constant("never-run" as const),
      decisions: decisionsArbitrary,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      state: fc.constantFrom("disabled" as const, "snapshot" as const),
      ageMs: ageArbitrary,
      decisions: decisionsArbitrary,
    }),
  },
);
/** A country with at least one running, synced source among any others. */
const syncedCountryArbitrary = fc
  .tuple(liveArbitrary, fc.array(sourceSpecArbitrary, { maxLength: 8 }))
  .map(([first, rest]) => [first, ...rest]);

describe("country health properties", () => {
  test("a source syncing more recently never makes its country read worse", () => {
    assertProperty(
      "a source syncing more recently never makes its country read worse",
      fc.property(
        syncedCountryArbitrary,
        fc.nat(),
        fc.integer({ min: 1, max: 20 * DAY_IN_MS }),
        (specs, pick, fresherByMs) => {
          const index = pick % specs.length;
          const fresher = specs.map((spec, at) =>
            at === index && spec.state === "live"
              ? { ...spec, ageMs: Math.max(0, spec.ageMs - fresherByMs) }
              : spec,
          );
          const before = countryOf(specs);
          const after = countryOf(fresher);
          expect(timedSeverity(after.health)).toBeLessThanOrEqual(
            timedSeverity(before.health),
          );
          expect(Date.parse(after.syncedAt ?? "")).toBeGreaterThanOrEqual(
            Date.parse(before.syncedAt ?? ""),
          );
        },
      ),
    );
  });

  test("a source holding at most half the decisions never makes its country stalled", () => {
    assertProperty(
      "a source holding at most half the decisions never makes its country stalled",
      fc.property(
        fc.array(
          fc.record({
            ageMs: fc.integer({ min: 0, max: COVERAGE_DELAYED_WITHIN_MS }),
            decisions: fc.integer({ min: 1, max: 1_000_000 }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        ageArbitrary,
        fc.double({ min: 0, max: 1, noNaN: true }),
        (others, minorAgeMs, minorFraction) => {
          const othersTotal = others.reduce(
            (total, { decisions }) => total + decisions,
            0,
          );
          const siblings = others.map(
            ({ ageMs, decisions }): CountrySourceSpec => ({
              state: "live",
              ageMs,
              decisions,
            }),
          );
          const minor = (ceiling: number): CountrySourceSpec => ({
            state: "live",
            ageMs: minorAgeMs,
            decisions: Math.floor(ceiling * minorFraction),
          });
          // At most half of the whole: minor <= others.
          expect(countryOf([...siblings, minor(othersTotal)]).health).not.toBe(
            CASE_LAW_COVERAGE_HEALTH.STALLED,
          );
          // At most a tenth of the whole: minor <= others / 9.
          const allCurrent = siblings.map((spec) =>
            spec.state === "live"
              ? {
                  ...spec,
                  ageMs: Math.min(spec.ageMs, COVERAGE_CURRENT_WITHIN_MS),
                }
              : spec,
          );
          expect(
            countryOf([...allCurrent, minor(othersTotal / 9)]).health,
          ).toBe(CASE_LAW_COVERAGE_HEALTH.CURRENT);
        },
      ),
    );
  });

  test("a country whose every synced source is stalled is stalled", () => {
    assertProperty(
      "a country whose every synced source is stalled is stalled",
      fc.property(
        fc.array(
          fc.record({
            state: fc.constant("live" as const),
            ageMs: fc.integer({
              min: COVERAGE_DELAYED_WITHIN_MS + 1,
              max: 60 * DAY_IN_MS,
            }),
            decisions: decisionsArbitrary,
          }),
          { minLength: 1, maxLength: 8 },
        ),
        fc.array(
          sourceSpecArbitrary.filter(({ state }) => state !== "live"),
          { maxLength: 4 },
        ),
        (stalled, untimed) => {
          expect(countryOf([...untimed, ...stalled]).health).toBe(
            CASE_LAW_COVERAGE_HEALTH.STALLED,
          );
        },
      ),
    );
  });

  test("the headline time and the headline state never disagree", () => {
    assertProperty(
      "the headline time and the headline state never disagree",
      fc.property(syncedCountryArbitrary, (specs) => {
        const { health, syncedAt } = countryOf(specs);
        const timeReads = sourceState({
          edition: LIVE,
          enabled: true,
          lastSyncAt: new Date(
            syncedAt ?? panic("A synced country has a time"),
          ),
          now: NOW,
        });
        // Current exactly when the time is; stalled only when the time is.
        expect(health === CASE_LAW_COVERAGE_HEALTH.CURRENT).toBe(
          timeReads === CASE_LAW_COVERAGE_HEALTH.CURRENT,
        );
        if (health === CASE_LAW_COVERAGE_HEALTH.STALLED) {
          expect(timeReads).toBe(CASE_LAW_COVERAGE_HEALTH.STALLED);
        }
      }),
    );
  });
});

/** A run of identical failed cycles, ending `lastAgoMs` before now. */
const failureRun = ({
  cycles,
  spanMs,
  lastAgoMs = 0,
}: {
  cycles: number;
  spanMs: number;
  lastAgoMs?: number;
}) => ({
  cycles,
  startedAtMs: NOW.getTime() - lastAgoMs - spanMs,
  lastAtMs: NOW.getTime() - lastAgoMs,
});

describe("a source whose latest attempts fail", () => {
  test("is failing from the run's first failure, never current on an older sync", () => {
    const run = failureRun({ cycles: 3, spanMs: 2 * 60 * 60 * 1000 });
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: true,
        failureRun: run,
        lastSyncAt: ago(60 * 60 * 1000),
        now: NOW,
      }),
    ).toEqual({
      state: CASE_LAW_COVERAGE_HEALTH.FAILING,
      since: new Date(run.startedAtMs).toISOString(),
      sameFailureCycles: 3,
      lastSyncAt: ago(60 * 60 * 1000).toISOString(),
    });
  });

  test("is parked once the run is long enough, with its next attempt", () => {
    const run = failureRun({
      cycles: ADAPTER_PARK_MIN_CYCLES,
      spanMs: ADAPTER_PARK_MIN_DURATION_MS,
    });
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: true,
        failureRun: run,
        lastSyncAt: null,
        now: NOW,
      }),
    ).toEqual({
      state: CASE_LAW_COVERAGE_HEALTH.PARKED,
      since: new Date(run.startedAtMs).toISOString(),
      nextAttemptAt: new Date(
        run.lastAtMs + ADAPTER_PARK_ATTEMPT_INTERVAL_MS,
      ).toISOString(),
      lastSyncAt: null,
    });
  });

  test("reads failing again once its daily attempt is due", () => {
    const run = failureRun({
      cycles: ADAPTER_PARK_MIN_CYCLES,
      spanMs: ADAPTER_PARK_MIN_DURATION_MS,
      lastAgoMs: ADAPTER_PARK_ATTEMPT_INTERVAL_MS,
    });
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: true,
        failureRun: run,
        lastSyncAt: null,
        now: NOW,
      }).state,
    ).toBe(CASE_LAW_COVERAGE_HEALTH.FAILING);
  });

  test("switched off or a snapshot, says so before any failure", () => {
    const run = failureRun({ cycles: 9, spanMs: DAY_IN_MS });
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: false,
        failureRun: run,
        lastSyncAt: null,
        now: NOW,
      }).state,
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DISABLED);
    expect(
      caseLawSourceHealth({
        edition: SNAPSHOT,
        enabled: true,
        failureRun: run,
        lastSyncAt: null,
        now: NOW,
      }).state,
    ).toBe(CASE_LAW_COVERAGE_HEALTH.SNAPSHOT);
  });

  test("weighs on its country by its last sync, and never as current", () => {
    const failing = (lastSyncAgoMs: number) => ({
      health: caseLawSourceHealth({
        edition: LIVE,
        enabled: true,
        failureRun: failureRun({ cycles: 2, spanMs: 60 * 60 * 1000 }),
        lastSyncAt: ago(lastSyncAgoMs),
        now: NOW,
      }),
      publishedDecisions: 1000,
    });
    // Synced an hour ago, failing since: delayed, not current.
    expect(caseLawCountryFreshness([failing(60 * 60 * 1000)], NOW).health).toBe(
      CASE_LAW_COVERAGE_HEALTH.DELAYED,
    );
    expect(
      caseLawCountryFreshness([failing(COVERAGE_DELAYED_WITHIN_MS + 1)], NOW)
        .health,
    ).toBe(CASE_LAW_COVERAGE_HEALTH.STALLED);
  });
});

describe("whether ingestion is running at all", () => {
  test("runs while some source recorded a cycle within the window", () => {
    expect(
      caseLawIngestionRun({
        lastEventAt: ago(COVERAGE_INGESTION_SILENT_AFTER_MS),
        now: NOW,
      }),
    ).toEqual({ state: "running" });
  });

  test("is not running past the window, and says since when", () => {
    const lastEventAt = ago(COVERAGE_INGESTION_SILENT_AFTER_MS + 1);
    expect(caseLawIngestionRun({ lastEventAt, now: NOW })).toEqual({
      state: "not-running",
      lastEventAt: lastEventAt.toISOString(),
    });
    expect(caseLawIngestionRun({ lastEventAt: null, now: NOW })).toEqual({
      state: "not-running",
      lastEventAt: null,
    });
  });
});

describe("the publisher-read outcome", () => {
  test("a run of failed reads outranks the last good one", () => {
    expect(
      caseLawPublishedTotalReadOf({
        reportedTotalReadAt: ago(0),
        reportedTotalUnreadableSince: ago(DAY_IN_MS),
      }),
    ).toEqual({ state: "unreadable", since: ago(DAY_IN_MS) });
    expect(
      caseLawPublishedTotalReadOf({
        reportedTotalReadAt: ago(0),
        reportedTotalUnreadableSince: null,
      }),
    ).toEqual({ state: "read" });
    expect(
      caseLawPublishedTotalReadOf({
        reportedTotalReadAt: null,
        reportedTotalUnreadableSince: null,
      }),
    ).toEqual({ state: "not-recorded" });
  });
});

const PUBLISHER_STATED_ROWS = {
  type: "count",
  basis: "publisher-stated",
  unit: { type: "stored-row" },
} as const satisfies PublisherTotalDeclaration;
const OWN_LISTING_ROWS = {
  type: "count",
  basis: "own-listing",
  unit: { type: "stored-row" },
} as const satisfies PublisherTotalDeclaration;
const OTHER_UNIT_COUNT = {
  type: "count",
  basis: "publisher-stated",
  unit: { type: "other", counts: "decisions, not stored rows" },
} as const satisfies PublisherTotalDeclaration;

/** A live source the publisher counts in rows, both counts fresh. */
const measuredRead = {
  edition: LIVE,
  publisherTotal: PUBLISHER_STATED_ROWS,
  reportedTotal: 1001,
  reportedTotalAsOf: ago(0),
  reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
  publishedTotalRead: { state: "read" },
  storedTotal: 1001,
  storedTotalAsOf: ago(0),
  now: NOW,
} as const satisfies Parameters<typeof caseLawSourceCompleteness>[0];

const reasonsOf = (read: Parameters<typeof caseLawSourceCompleteness>[0]) => {
  const verdict = caseLawSourceCompleteness(read);
  return verdict.state === "unverified"
    ? verdict.reasons.map(({ type }) => type)
    : [];
};

describe("source completeness", () => {
  test("complete only when the publisher's fresh, readable total in our unit is all held", () => {
    expect(caseLawSourceCompleteness(measuredRead)).toEqual({
      state: "complete",
      stored: 1001,
      storedAsOf: NOW.toISOString(),
      reported: 1001,
      reportedAsOf: NOW.toISOString(),
      reportedBy: CASE_LAW_TOTAL_REPORTER.PUBLISHER,
    });
  });

  test("incomplete names how many published decisions are missing", () => {
    expect(
      caseLawSourceCompleteness({ ...measuredRead, storedTotal: 990 }),
    ).toMatchObject({ state: "incomplete", missing: 11 });
  });

  test("a total that is not the publisher's own is shown, never stated complete", () => {
    expect(
      reasonsOf({
        ...measuredRead,
        reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.LISTING_CENSUS,
      }),
    ).toEqual([CASE_LAW_COMPLETENESS_REASON.SELF_MEASURED]);
    expect(
      reasonsOf({
        ...measuredRead,
        reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.OPERATOR,
      }),
    ).toEqual([CASE_LAW_COMPLETENESS_REASON.OPERATOR_STATED]);
  });

  test("a count the adapter declares from its own listing is self-measured, whatever origin the row still carries", () => {
    // A row the poll wrote before the adapter declared its listing basis.
    expect(
      reasonsOf({
        ...measuredRead,
        publisherTotal: OWN_LISTING_ROWS,
        reportedTotalOrigin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
      }),
    ).toEqual([CASE_LAW_COMPLETENESS_REASON.SELF_MEASURED]);
  });

  test("a snapshot's total, another unit, a round figure or more held than listed each unverify", () => {
    expect(reasonsOf({ ...measuredRead, edition: SNAPSHOT })).toEqual([
      CASE_LAW_COMPLETENESS_REASON.SNAPSHOT_DENOMINATOR,
    ]);
    expect(
      reasonsOf({ ...measuredRead, publisherTotal: OTHER_UNIT_COUNT }),
    ).toEqual([CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER]);
    expect(
      reasonsOf({
        ...measuredRead,
        reportedTotal: 10_000,
        storedTotal: 10_000,
      }),
    ).toEqual([CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT]);
    expect(reasonsOf({ ...measuredRead, storedTotal: 1002 })).toEqual([
      CASE_LAW_COMPLETENESS_REASON.HELD_EXCEEDS_PUBLISHED,
    ]);
  });

  test("a publisher stating none holds is not a round figure", () => {
    expect(
      caseLawSourceCompleteness({
        ...measuredRead,
        reportedTotal: 0,
        storedTotal: 0,
      }).state,
    ).toBe("complete");
  });

  test("each count's freshness window includes its boundary and is stale past it", () => {
    expect(
      reasonsOf({
        ...measuredRead,
        storedTotalAsOf: ago(COVERAGE_STORED_TOTAL_FRESH_WITHIN_MS),
        reportedTotalAsOf: ago(COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS),
      }),
    ).toEqual([]);
    const storedAsOf = ago(COVERAGE_STORED_TOTAL_FRESH_WITHIN_MS + 1);
    const reportedAsOf = ago(COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS + 1);
    const verdict = caseLawSourceCompleteness({
      ...measuredRead,
      storedTotalAsOf: storedAsOf,
      reportedTotalAsOf: reportedAsOf,
    });
    expect(verdict).toMatchObject({
      state: "unverified",
      reasons: [
        {
          type: CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE,
          asOf: storedAsOf.toISOString(),
        },
        {
          type: CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_STALE,
          asOf: reportedAsOf.toISOString(),
        },
      ],
    });
  });

  test("a publisher total that can no longer be read unverifies, with since when", () => {
    const since = ago(2 * DAY_IN_MS);
    expect(
      caseLawSourceCompleteness({
        ...measuredRead,
        publishedTotalRead: { state: "unreadable", since },
      }),
    ).toMatchObject({
      state: "unverified",
      reasons: [
        {
          type: CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE,
          since: since.toISOString(),
        },
      ],
    });
  });

  test("an unmeasured source and an uncounted one stay apart", () => {
    expect(
      caseLawSourceCompleteness({
        ...measuredRead,
        reportedTotal: null,
        reportedTotalAsOf: null,
        reportedTotalOrigin: null,
      }),
    ).toEqual({ state: "not-measured-yet", reasons: [] });
    expect(
      caseLawSourceCompleteness({
        ...measuredRead,
        storedTotal: null,
        storedTotalAsOf: null,
      }),
    ).toEqual({ state: "not-counted-yet", reasons: [] });
  });

  test("a source with nothing to compare yet still says since when its publisher cannot be read", () => {
    const since = ago(2 * DAY_IN_MS);
    const unreadable = { state: "unreadable", since } as const;
    const reasons = [
      {
        type: CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE,
        since: since.toISOString(),
      },
    ];
    expect(
      caseLawSourceCompleteness({
        ...measuredRead,
        reportedTotal: null,
        reportedTotalAsOf: null,
        reportedTotalOrigin: null,
        publishedTotalRead: unreadable,
      }),
    ).toEqual({ state: "not-measured-yet", reasons });
    expect(
      caseLawSourceCompleteness({
        ...measuredRead,
        storedTotal: null,
        storedTotalAsOf: null,
        publishedTotalRead: unreadable,
      }),
    ).toEqual({ state: "not-counted-yet", reasons });
  });
});

const instantArbitrary = fc
  .integer({ min: 0, max: 60 * DAY_IN_MS })
  .map((ageMs) => ago(ageMs));
const completenessReadArbitrary = fc.record({
  edition: fc.constantFrom(LIVE, SNAPSHOT),
  publisherTotal: fc.constantFrom(
    PUBLISHER_STATED_ROWS,
    OWN_LISTING_ROWS,
    OTHER_UNIT_COUNT,
  ),
  reportedTotal: fc.integer({ min: 0, max: 50_000 }),
  reportedTotalAsOf: instantArbitrary,
  reportedTotalOrigin: fc.constantFrom(...Object.values(SOURCE_TOTAL_ORIGIN)),
  publishedTotalRead: fc.oneof(
    fc.constant({ state: "read" } as const),
    fc.constant({ state: "not-recorded" } as const),
    instantArbitrary.map((since) => ({ state: "unreadable" as const, since })),
  ),
  storedTotal: fc.integer({ min: 0, max: 50_000 }),
  storedTotalAsOf: instantArbitrary,
  now: fc.constant(NOW),
});

describe("source completeness properties", () => {
  test("complete or incomplete only when every condition holds; otherwise every failed one is named", () => {
    assertProperty(
      "complete or incomplete only when every condition holds",
      fc.property(completenessReadArbitrary, (read) => {
        const verdict = caseLawSourceCompleteness(read);
        const conditionsHold =
          read.edition.type === "live" &&
          read.publisherTotal === PUBLISHER_STATED_ROWS &&
          read.reportedTotalOrigin === SOURCE_TOTAL_ORIGIN.ADAPTER_POLL &&
          read.publishedTotalRead.state !== "unreadable" &&
          !(read.reportedTotal > 0 && read.reportedTotal % 1000 === 0) &&
          read.storedTotal <= read.reportedTotal &&
          NOW.getTime() - read.storedTotalAsOf.getTime() <=
            COVERAGE_STORED_TOTAL_FRESH_WITHIN_MS &&
          NOW.getTime() - read.reportedTotalAsOf.getTime() <=
            COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS;
        expect(verdict.state === "unverified").toBe(!conditionsHold);
        if (verdict.state === "complete") {
          expect(verdict.stored).toBe(verdict.reported);
        }
        if (verdict.state === "incomplete") {
          expect(verdict.missing).toBe(read.reportedTotal - read.storedTotal);
          expect(verdict.missing).toBeGreaterThan(0);
        }
        if (verdict.state === "unverified") {
          const types = verdict.reasons.map(({ type }) => type);
          expect(new Set(types).size).toBe(types.length);
        }
      }),
    );
  });
});

describe("country completeness", () => {
  const complete = (n: number) =>
    ({
      state: "complete",
      stored: n,
      storedAsOf: NOW.toISOString(),
      reported: n,
      reportedAsOf: NOW.toISOString(),
      reportedBy: CASE_LAW_TOTAL_REPORTER.PUBLISHER,
    }) satisfies CaseLawSourceCompleteness;

  test("complete only when every source is", () => {
    expect(
      caseLawCountryCompleteness([complete(10), complete(5)]),
    ).toMatchObject({ state: "complete", measuredSources: 2, stored: 15 });
  });

  test("an incomplete source makes the country incomplete", () => {
    expect(
      caseLawCountryCompleteness([
        complete(10),
        { ...complete(5), state: "incomplete", missing: 2, reported: 7 },
      ]),
    ).toMatchObject({
      state: "incomplete",
      incompleteSources: 1,
      reported: 17,
    });
  });

  test("an unverified, unmeasured or uncounted source makes it unverified", () => {
    for (const other of [
      {
        ...complete(5),
        state: "unverified",
        reasons: [{ type: CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER }],
      },
      { state: "not-measured-yet", reasons: [] },
      { state: "not-counted-yet", reasons: [] },
    ] satisfies CaseLawSourceCompleteness[]) {
      expect(caseLawCountryCompleteness([complete(10), other]).state).toBe(
        "unverified",
      );
    }
  });

  test("a country with nothing measured states no ratio", () => {
    expect(
      caseLawCountryCompleteness([
        { state: "not-measured-yet", reasons: [] },
        { state: "not-counted-yet", reasons: [] },
      ]),
    ).toEqual({
      state: "not-measured-yet",
      measuredSources: 0,
      stored: 0,
      reported: 0,
      storedAsOf: null,
      completeSources: 0,
      incompleteSources: 0,
      unverifiedSources: 0,
      notMeasuredSources: 1,
      notCountedSources: 1,
    });
  });

  test("the summed count is stamped with its oldest part", () => {
    const older = "2026-06-01T00:00:00.000Z";
    expect(
      caseLawCountryCompleteness([
        complete(10),
        { ...complete(20), storedAsOf: older },
      ]).storedAsOf,
    ).toBe(older);
  });
});
