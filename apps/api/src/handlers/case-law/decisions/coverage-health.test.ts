import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { DAY_IN_MS } from "@stll/time";

import {
  CASE_LAW_COVERAGE_HEALTH,
  CASE_LAW_TOTAL_REPORTER,
  caseLawCountryCompleteness,
  caseLawCountryFreshness,
  type CaseLawCoverageHealth,
  type CaseLawSourceCompleteness,
  caseLawSourceCompleteness,
  caseLawSourceHealth,
  COVERAGE_CURRENT_WITHIN_MS,
  COVERAGE_DELAYED_WITHIN_MS,
  COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS,
} from "@/api/handlers/case-law/decisions/coverage-health";

const NOW = new Date("2026-09-19T12:00:00.000Z");
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const LIVE = { type: "live" } as const;
const SNAPSHOT = { type: "snapshot", snapshotDate: "2025-03-06" } as const;

describe("source health", () => {
  test("a source that synced on time is current however little it found", () => {
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: true,
        lastSyncAt: ago(0),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.CURRENT);
  });

  test("the current window includes its own boundary and excludes the next millisecond", () => {
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: true,
        lastSyncAt: ago(COVERAGE_CURRENT_WITHIN_MS),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.CURRENT);
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: true,
        lastSyncAt: ago(COVERAGE_CURRENT_WITHIN_MS + 1),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DELAYED);
  });

  test("the delayed window includes its own boundary and stalls past it", () => {
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: true,
        lastSyncAt: ago(COVERAGE_DELAYED_WITHIN_MS),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DELAYED);
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: true,
        lastSyncAt: ago(COVERAGE_DELAYED_WITHIN_MS + 1),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.STALLED);
  });

  test("a disabled source reads as disabled whatever its last sync says", () => {
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: false,
        lastSyncAt: ago(COVERAGE_DELAYED_WITHIN_MS * 10),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DISABLED);
    expect(
      caseLawSourceHealth({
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
        caseLawSourceHealth({
          edition: SNAPSHOT,
          enabled: true,
          lastSyncAt,
          now: NOW,
        }),
      ).toBe(CASE_LAW_COVERAGE_HEALTH.SNAPSHOT);
    }
    expect(
      caseLawSourceHealth({
        edition: SNAPSHOT,
        enabled: false,
        lastSyncAt: ago(0),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DISABLED);
  });

  test("a source that has never synced is unknown, not stalled", () => {
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        enabled: true,
        lastSyncAt: null,
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.UNKNOWN);
  });

  test("a sync stamped ahead of now reads as current rather than as a negative age", () => {
    expect(
      caseLawSourceHealth({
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
      lastSyncAt,
      now: NOW,
    }),
    lastSyncAt: lastSyncAt?.toISOString() ?? null,
    publishedDecisions: spec.decisions,
  };
};

const countryOf = (specs: readonly CountrySourceSpec[]) =>
  caseLawCountryFreshness(specs.map(countrySource));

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

const timedSeverity = (health: CaseLawCoverageHealth) => {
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
        const timeReads = caseLawSourceHealth({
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

describe("source completeness", () => {
  const measured = {
    reportedTotal: 1000,
    reportedTotalAsOf: ago(0),
    reportedBy: CASE_LAW_TOTAL_REPORTER.PUBLISHER,
    storedTotal: 950,
    storedTotalAsOf: ago(0),
    now: NOW,
  } as const;

  test("a source with both numbers recorded is measured and carries both as-of instants", () => {
    expect(caseLawSourceCompleteness(measured)).toEqual({
      state: "measured",
      stored: 950,
      storedAsOf: NOW.toISOString(),
      reported: 1000,
      reportedAsOf: NOW.toISOString(),
      reportedBy: CASE_LAW_TOTAL_REPORTER.PUBLISHER,
    });
  });

  test("the freshness window includes its own boundary and goes stale past it", () => {
    expect(
      caseLawSourceCompleteness({
        ...measured,
        reportedTotalAsOf: ago(COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS),
      }).state,
    ).toBe("measured");
    expect(
      caseLawSourceCompleteness({
        ...measured,
        reportedTotalAsOf: ago(COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS + 1),
      }).state,
    ).toBe("stale");
  });

  test("staleness is the publisher total's age, not the corpus count's", () => {
    // The corpus count is refreshed by ingestion on its own schedule; an old
    // count does not make the publisher's number out of date.
    expect(
      caseLawSourceCompleteness({
        ...measured,
        storedTotalAsOf: ago(COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS * 4),
      }).state,
    ).toBe("measured");
  });

  test("a source nobody has asked the publisher about says so", () => {
    expect(
      caseLawSourceCompleteness({
        ...measured,
        reportedTotal: null,
        reportedTotalAsOf: null,
        reportedBy: null,
      }),
    ).toEqual({ state: "not-measured-yet" });
  });

  test("a source whose corpus was never counted is distinct from one never asked about", () => {
    expect(
      caseLawSourceCompleteness({
        ...measured,
        storedTotal: null,
        storedTotalAsOf: null,
      }),
    ).toEqual({ state: "not-counted-yet" });
  });

  test("a counted but empty source reports zero held, not unknown", () => {
    expect(
      caseLawSourceCompleteness({ ...measured, storedTotal: 0 }),
    ).toMatchObject({ state: "measured", stored: 0 });
  });

  test("an operator-supplied total is carried as such", () => {
    expect(
      caseLawSourceCompleteness({
        ...measured,
        reportedBy: CASE_LAW_TOTAL_REPORTER.OPERATOR,
      }),
    ).toMatchObject({
      state: "measured",
      reportedBy: CASE_LAW_TOTAL_REPORTER.OPERATOR,
    });
  });
});

describe("country completeness", () => {
  const at = (iso: string) => new Date(iso).toISOString();
  const measured = (
    stored: number,
    reported: number,
    storedAsOf = at("2026-09-19T12:00:00.000Z"),
  ) =>
    ({
      state: "measured",
      stored,
      storedAsOf,
      reported,
      reportedAsOf: NOW.toISOString(),
      reportedBy: CASE_LAW_TOTAL_REPORTER.PUBLISHER,
    }) satisfies CaseLawSourceCompleteness;

  test("only measured sources are summed and the rest are counted beside the sum", () => {
    expect(
      caseLawCountryCompleteness([
        measured(100, 120),
        measured(50, 50),
        { state: "not-measured-yet" },
        { state: "not-counted-yet" },
      ]),
    ).toEqual({
      measuredSources: 2,
      stored: 150,
      reported: 170,
      storedAsOf: at("2026-09-19T12:00:00.000Z"),
      staleSources: 0,
      notMeasuredSources: 1,
      notCountedSources: 1,
    });
  });

  test("the summed count is stamped with its oldest part, never its newest", () => {
    const { storedAsOf } = caseLawCountryCompleteness([
      measured(10, 10, at("2026-09-19T12:00:00.000Z")),
      measured(20, 20, at("2026-06-01T00:00:00.000Z")),
      measured(30, 30, at("2026-08-15T00:00:00.000Z")),
    ]);
    expect(storedAsOf).toBe(at("2026-06-01T00:00:00.000Z"));
  });

  test("a stale source is summed and counted as stale", () => {
    expect(
      caseLawCountryCompleteness([
        { ...measured(10, 10), state: "stale" },
        measured(5, 5),
      ]),
    ).toMatchObject({ measuredSources: 2, stored: 15, staleSources: 1 });
  });

  test("a country holding only unmeasured sources reports no ratio at all", () => {
    expect(
      caseLawCountryCompleteness([
        { state: "not-measured-yet" },
        { state: "not-counted-yet" },
      ]),
    ).toEqual({
      measuredSources: 0,
      stored: 0,
      reported: 0,
      storedAsOf: null,
      staleSources: 0,
      notMeasuredSources: 1,
      notCountedSources: 1,
    });
  });

  // The API states the counts and never a ratio: a publisher total that lags
  // the corpus leaves stored above reported, and capping that here would hide
  // the lag from every reader instead of only from the percentage.
  test("a stored count above the publisher total survives the roll-up unchanged", () => {
    const { reported, stored } = caseLawCountryCompleteness([
      measured(120, 100),
    ]);
    expect(stored).toBe(120);
    expect(reported).toBe(100);
  });
});
