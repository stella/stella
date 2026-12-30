import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  ADAPTER_MANIFESTS,
  ADAPTER_SCHEDULE,
  COVERAGE_COUNT_FRESH_WITHIN_MS,
  IMPORT_SOURCE_MANIFESTS,
  type PublisherTotalDeclaration,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { assertProperty } from "@stll/property-testing";
import { DAY_IN_MS } from "@stll/time";

import { SOURCE_TOTAL_ORIGIN } from "@/api/db/schema";
import {
  CASE_LAW_TOTAL_REPORTER,
  type CaseLawCompletenessReason,
  caseLawCountryCompleteness,
  caseLawCountryFreshness,
  caseLawIngestionRun,
  type CaseLawPublishedTotalRead,
  caseLawPublishedTotalReadOf,
  type CaseLawSourceCompleteness,
  caseLawSourceCompleteness,
  type CaseLawSourceHealth,
  caseLawSourceHealth,
  COVERAGE_CLOCK_SKEW_MS,
  COVERAGE_CURRENT_WITHIN_MS,
  COVERAGE_DELAYED_WITHIN_MS,
  COVERAGE_INGESTION_SILENT_AFTER_MS,
  FAILING_MIN_ATTEMPTS,
} from "@/api/handlers/case-law/decisions/coverage-health";
import {
  type SourceReconciliation,
  sourceReconciliationOf,
} from "@/api/handlers/case-law/decisions/coverage-years";
import {
  ADAPTER_PARK_MIN_CYCLES,
  ADAPTER_PARK_MIN_DURATION_MS,
  type SourceFailureRuns,
} from "@/api/handlers/case-law/ingestion/adapter-park";
import {
  CASE_LAW_COMPLETENESS_REASON,
  CASE_LAW_COVERAGE_HEALTH,
  type CaseLawCountryHealth,
} from "@/api/lib/case-law/coverage-verdict-contract";
import { PUBLICATION_COVERAGE_BASIS } from "@/api/lib/case-law/publication-coverage-contract";

const NOW = new Date("2026-09-19T12:00:00.000Z");
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const LIVE = { type: "live" } as const;
const SNAPSHOT = { type: "snapshot", snapshotDate: "2025-03-06" } as const;
const STANDING = ADAPTER_SCHEDULE.STANDING;

/** A source asked just now while ingestion runs. */
const ASKED = { lastAttemptAt: ago(0), lastEventAt: ago(0) } as const;

/**
 * A standing source with no failing run, asked just now: the timed states
 * alone.
 */
const sourceState = (
  read: Omit<
    Parameters<typeof caseLawSourceHealth>[0],
    "failureRun" | "lastAttemptAt" | "lastEventAt" | "schedule"
  >,
) =>
  caseLawSourceHealth({
    ...read,
    ...ASKED,
    schedule: STANDING,
    failureRun: null,
  }).state;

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

  test("a sync stamped ahead of now within clock skew is current; further ahead it is no sync", () => {
    expect(
      sourceState({
        edition: LIVE,
        enabled: true,
        lastSyncAt: new Date(NOW.getTime() + COVERAGE_CLOCK_SKEW_MS),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.CURRENT);
    expect(
      sourceState({
        edition: LIVE,
        enabled: true,
        lastSyncAt: new Date(NOW.getTime() + COVERAGE_CLOCK_SKEW_MS + 1),
        now: NOW,
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.UNKNOWN);
  });
});

const HOUR_IN_MS = 60 * 60 * 1000;

/**
 * Failure runs as the run function returns them: `failedCycles` failed
 * attempts in a row by status, the last `lastAgoMs` before now, and the park
 * run at their end when there is one.
 */
const runs = ({
  failedCycles,
  spanMs,
  lastAgoMs = 0,
  park = null,
}: {
  failedCycles: number;
  spanMs: number;
  lastAgoMs?: number;
  park?: { cycles: number; spanMs: number } | null;
}): SourceFailureRuns => {
  const lastAtMs = NOW.getTime() - lastAgoMs;
  return {
    failedCycles,
    failingSinceMs: lastAtMs - spanMs,
    lastAtMs,
    park:
      park === null
        ? null
        : {
            cycles: park.cycles,
            startedAtMs: lastAtMs - park.spanMs,
            lastAtMs,
          },
  };
};

/** A live, enabled source without a failing run, at the given attempt times. */
const sourceStateUnasked = ({
  lastAttemptAt,
  lastEventAt,
  lastSyncAt,
}: {
  lastAttemptAt: Date | null;
  lastEventAt: Date | null;
  lastSyncAt: Date | null;
}) =>
  caseLawSourceHealth({
    edition: LIVE,
    schedule: STANDING,
    enabled: true,
    failureRun: null,
    lastAttemptAt,
    lastEventAt,
    lastSyncAt,
    now: NOW,
  }).state;

describe("a source whose latest attempts fail", () => {
  test("one or two failed attempts after a sync change nothing visible", () => {
    for (const failedCycles of [1, FAILING_MIN_ATTEMPTS - 1]) {
      expect(
        caseLawSourceHealth({
          ...ASKED,
          edition: LIVE,
          schedule: STANDING,
          enabled: true,
          failureRun: runs({ failedCycles, spanMs: HOUR_IN_MS }),
          lastSyncAt: ago(HOUR_IN_MS),
          now: NOW,
        }),
      ).toEqual({
        state: CASE_LAW_COVERAGE_HEALTH.CURRENT,
        lastSyncAt: ago(HOUR_IN_MS).toISOString(),
      });
    }
  });

  test("three failed attempts read failing from the first of them, however fresh the sync", () => {
    // Each cycle stores page one and then fails, so the sync time advances
    // with every attempt and no park run forms.
    const run = runs({
      failedCycles: FAILING_MIN_ATTEMPTS,
      spanMs: HOUR_IN_MS,
    });
    expect(
      caseLawSourceHealth({
        ...ASKED,
        edition: LIVE,
        schedule: STANDING,
        enabled: true,
        failureRun: run,
        lastSyncAt: ago(0),
        now: NOW,
      }),
    ).toEqual({
      state: CASE_LAW_COVERAGE_HEALTH.FAILING,
      since: new Date(run.failingSinceMs).toISOString(),
      failedAttempts: FAILING_MIN_ATTEMPTS,
      lastSyncAt: ago(0).toISOString(),
    });
  });

  test("a long matching failure run reports failures without promising a retry time", () => {
    const run = runs({
      failedCycles: 40,
      spanMs: 2 * ADAPTER_PARK_MIN_DURATION_MS,
      park: {
        cycles: ADAPTER_PARK_MIN_CYCLES,
        spanMs: ADAPTER_PARK_MIN_DURATION_MS,
      },
    });
    expect(
      caseLawSourceHealth({
        ...ASKED,
        edition: LIVE,
        schedule: STANDING,
        enabled: true,
        failureRun: run,
        lastSyncAt: null,
        now: NOW,
      }),
    ).toEqual({
      state: CASE_LAW_COVERAGE_HEALTH.FAILING,
      since: new Date(run.failingSinceMs).toISOString(),
      failedAttempts: run.failedCycles,
      lastSyncAt: null,
    });
  });
});

describe("a source nothing asks while ingestion runs", () => {
  test("reads not run since its last attempt, whatever that attempt said", () => {
    const lastAttemptAt = ago(COVERAGE_INGESTION_SILENT_AFTER_MS + 1);
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        schedule: STANDING,
        enabled: true,
        failureRun: runs({ failedCycles: 40, spanMs: DAY_IN_MS }),
        lastAttemptAt,
        lastEventAt: ago(0),
        lastSyncAt: ago(80 * DAY_IN_MS),
        now: NOW,
      }),
    ).toEqual({
      state: CASE_LAW_COVERAGE_HEALTH.NOT_RUN,
      lastAttemptAt: lastAttemptAt.toISOString(),
      lastSyncAt: ago(80 * DAY_IN_MS).toISOString(),
    });
  });

  test("a source run on request is never not run: its own cycles speak for it", () => {
    const lastSyncAt = ago(COVERAGE_INGESTION_SILENT_AFTER_MS + 1);
    const read = {
      edition: LIVE,
      schedule: ADAPTER_SCHEDULE.ON_REQUEST,
      enabled: true,
      lastEventAt: ago(0),
      lastSyncAt,
      now: NOW,
    } as const;
    for (const lastAttemptAt of [null, lastSyncAt]) {
      expect(
        caseLawSourceHealth({ ...read, failureRun: null, lastAttemptAt }),
      ).toEqual({
        state: "on-request",
        failure: null,
        lastSyncAt: lastSyncAt.toISOString(),
      });
    }
    const run = runs({ failedCycles: FAILING_MIN_ATTEMPTS, spanMs: DAY_IN_MS });
    expect(
      caseLawSourceHealth({ ...read, failureRun: run, lastAttemptAt: null }),
    ).toEqual({
      state: "on-request",
      lastSyncAt: lastSyncAt.toISOString(),
      failure: {
        since: new Date(run.failingSinceMs).toISOString(),
        failedAttempts: run.failedCycles,
      },
    });
  });

  test("a source never asked reads not run yet, with no date", () => {
    expect(
      caseLawSourceHealth({
        edition: LIVE,
        schedule: STANDING,
        enabled: true,
        failureRun: null,
        lastAttemptAt: null,
        lastEventAt: ago(0),
        lastSyncAt: null,
        now: NOW,
      }),
    ).toEqual({
      state: CASE_LAW_COVERAGE_HEALTH.NOT_RUN,
      lastAttemptAt: null,
      lastSyncAt: null,
    });
  });

  test("while nothing runs at all no source is singled out", () => {
    expect(
      sourceStateUnasked({
        lastAttemptAt: ago(30 * DAY_IN_MS),
        lastEventAt: ago(COVERAGE_INGESTION_SILENT_AFTER_MS + 1),
        lastSyncAt: ago(30 * DAY_IN_MS),
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.STALLED);
  });

  test("an event stamped ahead of now past skew shows no activity", () => {
    const ahead = new Date(NOW.getTime() + COVERAGE_CLOCK_SKEW_MS + 1);
    // A future latest event does not make ingestion read as running.
    expect(
      sourceStateUnasked({
        lastAttemptAt: ago(3 * DAY_IN_MS),
        lastEventAt: ahead,
        lastSyncAt: ago(3 * DAY_IN_MS),
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DELAYED);
    // A source's future attempt is no attempt while the rest run.
    expect(
      sourceStateUnasked({
        lastAttemptAt: ahead,
        lastEventAt: ago(0),
        lastSyncAt: ago(0),
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.NOT_RUN);
  });

  test("an attempt within the silence bound is asked, its edge included", () => {
    expect(
      sourceStateUnasked({
        lastAttemptAt: ago(COVERAGE_INGESTION_SILENT_AFTER_MS),
        lastEventAt: ago(0),
        lastSyncAt: ago(10 * DAY_IN_MS),
      }),
    ).toBe(CASE_LAW_COVERAGE_HEALTH.STALLED);
  });
});

/** Every age a stored instant is read at: the windows' edges and skew. */
const syncAges = [
  0,
  COVERAGE_CURRENT_WITHIN_MS,
  COVERAGE_CURRENT_WITHIN_MS + 1,
  COVERAGE_DELAYED_WITHIN_MS,
  COVERAGE_DELAYED_WITHIN_MS + 1,
  -COVERAGE_CLOCK_SKEW_MS,
  -COVERAGE_CLOCK_SKEW_MS - 1,
] as const;

/** The health rule restated independently of the code, as the oracle. */
const expectedHealthState = ({
  enabled,
  snapshot,
  standing,
  syncAgeMs,
  failureRun,
  attemptAgeMs,
  eventAgeMs,
}: {
  enabled: boolean;
  snapshot: boolean;
  standing: boolean;
  syncAgeMs: number | null;
  failureRun: SourceFailureRuns | null;
  attemptAgeMs: number | null;
  eventAgeMs: number | null;
}) => {
  if (!enabled) {
    return CASE_LAW_COVERAGE_HEALTH.DISABLED;
  }
  if (snapshot) {
    return CASE_LAW_COVERAGE_HEALTH.SNAPSHOT;
  }
  if (!standing) {
    return CASE_LAW_COVERAGE_HEALTH.ON_REQUEST;
  }
  // An event stamped ahead of now past skew observed nothing.
  const observed = (ageMs: number | null) =>
    ageMs !== null && ageMs >= -5 * 60 * 1000 && ageMs <= 2 * DAY_IN_MS;
  if (observed(eventAgeMs) && !observed(attemptAgeMs)) {
    return CASE_LAW_COVERAGE_HEALTH.NOT_RUN;
  }
  if (failureRun !== null && failureRun.failedCycles >= 3) {
    return CASE_LAW_COVERAGE_HEALTH.FAILING;
  }
  if (syncAgeMs === null || syncAgeMs < -5 * 60 * 1000) {
    return CASE_LAW_COVERAGE_HEALTH.UNKNOWN;
  }
  if (syncAgeMs <= 2 * DAY_IN_MS) {
    return CASE_LAW_COVERAGE_HEALTH.CURRENT;
  }
  return syncAgeMs <= 7 * DAY_IN_MS
    ? CASE_LAW_COVERAGE_HEALTH.DELAYED
    : CASE_LAW_COVERAGE_HEALTH.STALLED;
};

const failureRunCases: (SourceFailureRuns | null)[] = [
  null,
  ...[1, 2, 3, 4, 1000].flatMap((failedCycles) =>
    [0, DAY_IN_MS].flatMap((lastAgoMs) => [
      runs({ failedCycles, spanMs: 2 * DAY_IN_MS, lastAgoMs }),
      ...[4, 5].flatMap((cycles) =>
        [6 * HOUR_IN_MS - 1, 6 * HOUR_IN_MS].map((spanMs) =>
          runs({
            failedCycles,
            spanMs: 2 * DAY_IN_MS,
            lastAgoMs,
            park: { cycles, spanMs },
          }),
        ),
      ),
    ]),
  ),
];

/** Every age an attempt or the latest event is read at: the bound's edge. */
const attemptAges = [
  null,
  0,
  COVERAGE_INGESTION_SILENT_AFTER_MS,
  COVERAGE_INGESTION_SILENT_AFTER_MS + 1,
  -COVERAGE_CLOCK_SKEW_MS,
  -COVERAGE_CLOCK_SKEW_MS - 1,
] as const;

describe("source health truth table", () => {
  test("every combination of switch, edition, schedule, sync age, failure runs and attempts reads as the rule states", () => {
    let cases = 0;
    for (const enabled of [true, false]) {
      for (const snapshot of [false, true]) {
        for (const schedule of Object.values(ADAPTER_SCHEDULE)) {
          for (const syncAgeMs of [null, ...syncAges]) {
            for (const failureRun of failureRunCases) {
              for (const attemptAgeMs of attemptAges) {
                for (const eventAgeMs of attemptAges) {
                  const health = caseLawSourceHealth({
                    edition: snapshot ? SNAPSHOT : LIVE,
                    schedule,
                    enabled,
                    failureRun,
                    lastAttemptAt:
                      attemptAgeMs === null ? null : ago(attemptAgeMs),
                    lastEventAt: eventAgeMs === null ? null : ago(eventAgeMs),
                    lastSyncAt: syncAgeMs === null ? null : ago(syncAgeMs),
                    now: NOW,
                  });
                  expect(health.state).toBe(
                    expectedHealthState({
                      enabled,
                      snapshot,
                      standing: schedule === ADAPTER_SCHEDULE.STANDING,
                      syncAgeMs,
                      failureRun,
                      attemptAgeMs,
                      eventAgeMs,
                    }),
                  );
                  if (health.state === CASE_LAW_COVERAGE_HEALTH.FAILING) {
                    expect(health.since).toBe(
                      new Date(
                        failureRun?.failingSinceMs ??
                          panic("A failing source has runs"),
                      ).toISOString(),
                    );
                  }
                  cases += 1;
                }
              }
            }
          }
        }
      }
    }
    expect(cases).toBe(
      2 * 2 * 2 * 8 * failureRunCases.length * attemptAges.length ** 2,
    );
  });
});

/** One representative of each source health, as the country rule reads it. */
const HEALTH_CASES = {
  current: {
    state: CASE_LAW_COVERAGE_HEALTH.CURRENT,
    lastSyncAt: ago(0).toISOString(),
  },
  delayed: {
    state: CASE_LAW_COVERAGE_HEALTH.DELAYED,
    lastSyncAt: ago(4 * DAY_IN_MS).toISOString(),
  },
  stalled: {
    state: CASE_LAW_COVERAGE_HEALTH.STALLED,
    lastSyncAt: ago(10 * DAY_IN_MS).toISOString(),
  },
  failingFresh: {
    state: CASE_LAW_COVERAGE_HEALTH.FAILING,
    since: ago(HOUR_IN_MS).toISOString(),
    failedAttempts: 3,
    lastSyncAt: ago(0).toISOString(),
  },
  failingNeverSynced: {
    state: CASE_LAW_COVERAGE_HEALTH.FAILING,
    since: ago(HOUR_IN_MS).toISOString(),
    failedAttempts: 3,
    lastSyncAt: null,
  },
  notRunOld: {
    state: CASE_LAW_COVERAGE_HEALTH.NOT_RUN,
    lastAttemptAt: ago(60 * DAY_IN_MS).toISOString(),
    lastSyncAt: ago(60 * DAY_IN_MS).toISOString(),
  },
  notRunNever: {
    state: CASE_LAW_COVERAGE_HEALTH.NOT_RUN,
    lastAttemptAt: null,
    lastSyncAt: null,
  },
  onRequest: {
    state: CASE_LAW_COVERAGE_HEALTH.ON_REQUEST,
    lastSyncAt: ago(0).toISOString(),
    failure: null,
  },
  unknown: { state: CASE_LAW_COVERAGE_HEALTH.UNKNOWN },
  disabled: { state: CASE_LAW_COVERAGE_HEALTH.DISABLED },
  snapshot: { state: CASE_LAW_COVERAGE_HEALTH.SNAPSHOT },
} as const satisfies Record<string, CaseLawSourceHealth>;

type HealthCase = keyof typeof HEALTH_CASES;
const HEALTH_CASE_KEYS: readonly HealthCase[] = [
  "current",
  "delayed",
  "stalled",
  "failingFresh",
  "failingNeverSynced",
  "notRunOld",
  "notRunNever",
  "onRequest",
  "unknown",
  "disabled",
  "snapshot",
];

test("the country cases name every representative once", () => {
  const listed: readonly string[] = HEALTH_CASE_KEYS;
  expect(listed.toSorted()).toEqual(Object.keys(HEALTH_CASES).toSorted());
});

/** The country rule restated independently of the code, as the oracle. */
const expectedCountry = (
  sources: readonly {
    health: CaseLawSourceHealth;
    publishedDecisions: number;
  }[],
): CaseLawCountryHealth => {
  const expected = sources.filter(
    ({ health }) =>
      health.state !== CASE_LAW_COVERAGE_HEALTH.ON_REQUEST &&
      health.state !== CASE_LAW_COVERAGE_HEALTH.DISABLED &&
      health.state !== CASE_LAW_COVERAGE_HEALTH.SNAPSHOT,
  );
  if (expected.length === 0) {
    if (
      sources.every(
        ({ health }) => health.state === CASE_LAW_COVERAGE_HEALTH.ON_REQUEST,
      )
    ) {
      return CASE_LAW_COVERAGE_HEALTH.UNKNOWN;
    }
    return sources.some(
      ({ health }) => health.state === CASE_LAW_COVERAGE_HEALTH.SNAPSHOT,
    )
      ? CASE_LAW_COVERAGE_HEALTH.SNAPSHOT
      : CASE_LAW_COVERAGE_HEALTH.DISABLED;
  }
  if (
    expected.every(
      ({ health }) => health.state === CASE_LAW_COVERAGE_HEALTH.CURRENT,
    )
  ) {
    return CASE_LAW_COVERAGE_HEALTH.CURRENT;
  }
  if (
    expected.every(
      ({ health }) => health.state === CASE_LAW_COVERAGE_HEALTH.UNKNOWN,
    )
  ) {
    return CASE_LAW_COVERAGE_HEALTH.UNKNOWN;
  }
  const isStalled = (health: CaseLawSourceHealth) => {
    switch (health.state) {
      case CASE_LAW_COVERAGE_HEALTH.STALLED:
      case CASE_LAW_COVERAGE_HEALTH.UNKNOWN:
        return true;
      case CASE_LAW_COVERAGE_HEALTH.FAILING:
      case CASE_LAW_COVERAGE_HEALTH.NOT_RUN:
        return (
          health.lastSyncAt === null ||
          NOW.getTime() - Date.parse(health.lastSyncAt) > 2 * DAY_IN_MS
        );
      case CASE_LAW_COVERAGE_HEALTH.CURRENT:
      case CASE_LAW_COVERAGE_HEALTH.DELAYED:
      case CASE_LAW_COVERAGE_HEALTH.DISABLED:
      case CASE_LAW_COVERAGE_HEALTH.ON_REQUEST:
      case CASE_LAW_COVERAGE_HEALTH.SNAPSHOT:
        return false;
      default:
        health satisfies never;
        return panic("Unhandled source health");
    }
  };
  const unweighted = expected.every(
    ({ publishedDecisions }) => publishedDecisions === 0,
  );
  const weight = (decisions: number) => (unweighted ? 1 : decisions);
  const total = expected.reduce(
    (sum, { publishedDecisions }) => sum + weight(publishedDecisions),
    0,
  );
  const stalled = expected
    .filter(({ health }) => isStalled(health))
    .reduce(
      (sum, { publishedDecisions }) => sum + weight(publishedDecisions),
      0,
    );
  return 2 * stalled > total
    ? CASE_LAW_COVERAGE_HEALTH.STALLED
    : CASE_LAW_COVERAGE_HEALTH.DELAYED;
};

test("on-request manifests never change country freshness at any sync age", async () => {
  const standing = Array.from({ length: 5 }, () => ({
    health: HEALTH_CASES.current,
    publishedDecisions: 1,
  }));
  const baseline = caseLawCountryFreshness(standing, NOW);
  await assertProperty(
    "on-request manifests never change country freshness at any sync age",
    fc.property(
      fc.option(fc.integer({ min: 0, max: NOW.getTime() })),
      fc.boolean(),
      (age, failing) => {
        for (const manifest of Object.values({
          ...ADAPTER_MANIFESTS,
          ...IMPORT_SOURCE_MANIFESTS,
        })) {
          if (manifest.schedule !== ADAPTER_SCHEDULE.ON_REQUEST) {
            continue;
          }
          const lastSyncAt = age === null ? null : ago(age);
          const health = caseLawSourceHealth({
            enabled: true,
            edition: "edition" in manifest ? manifest.edition : SNAPSHOT,
            schedule: manifest.schedule,
            lastSyncAt,
            lastAttemptAt: lastSyncAt,
            lastEventAt: NOW,
            now: NOW,
            failureRun: failing
              ? runs({ failedCycles: FAILING_MIN_ATTEMPTS, spanMs: DAY_IN_MS })
              : null,
          });
          const source = { health, publishedDecisions: 100 };
          expect(caseLawCountryFreshness([...standing, source], NOW)).toEqual(
            baseline,
          );
          expect(caseLawCountryFreshness([source], NOW).health).not.toBe(
            "current",
          );
        }
      },
    ),
    {
      examples: [
        [12 * DAY_IN_MS, false],
        [0, true],
        [null, false],
      ],
    },
  );
});

describe("country health", () => {
  test("a source nothing asks is an exception in its country", () => {
    expect(
      caseLawCountryFreshness(
        [
          { health: HEALTH_CASES.current, publishedDecisions: 465_000 },
          { health: HEALTH_CASES.notRunOld, publishedDecisions: 40 },
        ],
        NOW,
      ).health,
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DELAYED);
  });

  test("a minor failing source keeps a country of current main courts from reading current", () => {
    expect(
      caseLawCountryFreshness(
        [
          { health: HEALTH_CASES.current, publishedDecisions: 465_000 },
          { health: HEALTH_CASES.failingFresh, publishedDecisions: 40 },
        ],
        NOW,
      ).health,
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DELAYED);
  });

  test("a switched-off main source neither counts nor makes the rest current by its absence", () => {
    expect(
      caseLawCountryFreshness(
        [
          { health: HEALTH_CASES.disabled, publishedDecisions: 900_000 },
          { health: HEALTH_CASES.stalled, publishedDecisions: 10 },
        ],
        NOW,
      ).health,
    ).toBe(CASE_LAW_COVERAGE_HEALTH.STALLED);
    expect(
      caseLawCountryFreshness(
        [
          { health: HEALTH_CASES.disabled, publishedDecisions: 900_000 },
          { health: HEALTH_CASES.snapshot, publishedDecisions: 10 },
        ],
        NOW,
      ),
    ).toEqual({
      health: CASE_LAW_COVERAGE_HEALTH.SNAPSHOT,
      latestSourceSyncAt: null,
      sourcesBehind: 0,
    });
  });

  test("a source never synced and failing is an exception, weighed as stalled", () => {
    expect(
      caseLawCountryFreshness(
        [
          { health: HEALTH_CASES.current, publishedDecisions: 10 },
          { health: HEALTH_CASES.failingNeverSynced, publishedDecisions: 0 },
        ],
        NOW,
      ).health,
    ).toBe(CASE_LAW_COVERAGE_HEALTH.DELAYED);
  });

  test("a country states its newest sync and counts the source behind it", () => {
    const yesterday = new Date(NOW.getTime() - DAY_IN_MS).toISOString();
    const stalledSince = new Date(NOW.getTime() - 17 * DAY_IN_MS).toISOString();
    expect(
      caseLawCountryFreshness(
        [
          {
            health: { state: "current", lastSyncAt: yesterday },
            publishedDecisions: 900_000,
          },
          {
            health: { state: "current", lastSyncAt: yesterday },
            publishedDecisions: 160_000,
          },
          {
            health: { state: "stalled", lastSyncAt: stalledSince },
            publishedDecisions: 4000,
          },
        ],
        NOW,
      ),
    ).toEqual({
      health: CASE_LAW_COVERAGE_HEALTH.DELAYED,
      latestSourceSyncAt: yesterday,
      sourcesBehind: 1,
    });
  });

  test("every combination of up to three sources and weights reads as the rule states", () => {
    const weights = [0, 1, 10] as const;
    let cases = 0;
    const check = (
      sources: { health: CaseLawSourceHealth; publishedDecisions: number }[],
    ) => {
      const country = caseLawCountryFreshness(sources, NOW);
      expect(country.health).toBe(expectedCountry(sources));
      const expected = sources.filter(
        ({ health }) =>
          health.state !== CASE_LAW_COVERAGE_HEALTH.ON_REQUEST &&
          health.state !== CASE_LAW_COVERAGE_HEALTH.DISABLED &&
          health.state !== CASE_LAW_COVERAGE_HEALTH.SNAPSHOT,
      );
      // The newest sync among the sources expected to update.
      const syncs = expected.flatMap(({ health }) =>
        !("lastSyncAt" in health) || health.lastSyncAt === null
          ? []
          : [health.lastSyncAt],
      );
      if (
        country.health !== CASE_LAW_COVERAGE_HEALTH.UNKNOWN &&
        country.health !== CASE_LAW_COVERAGE_HEALTH.DISABLED &&
        country.health !== CASE_LAW_COVERAGE_HEALTH.SNAPSHOT
      ) {
        expect(country.latestSourceSyncAt).toBe(
          syncs.toSorted().at(-1) ?? null,
        );
      }
      // Every source expected to update that is not current is behind.
      expect(country.sourcesBehind).toBe(
        expected.filter(
          ({ health }) => health.state !== CASE_LAW_COVERAGE_HEALTH.CURRENT,
        ).length,
      );
      cases += 1;
    };
    check([]);
    for (const a of HEALTH_CASE_KEYS) {
      for (const wa of weights) {
        check([{ health: HEALTH_CASES[a], publishedDecisions: wa }]);
        for (const b of HEALTH_CASE_KEYS) {
          for (const wb of weights) {
            check([
              { health: HEALTH_CASES[a], publishedDecisions: wa },
              { health: HEALTH_CASES[b], publishedDecisions: wb },
            ]);
            for (const c of HEALTH_CASE_KEYS) {
              for (const wc of weights) {
                check([
                  { health: HEALTH_CASES[a], publishedDecisions: wa },
                  { health: HEALTH_CASES[b], publishedDecisions: wb },
                  { health: HEALTH_CASES[c], publishedDecisions: wc },
                ]);
              }
            }
          }
        }
      }
    }
    const n = HEALTH_CASE_KEYS.length * weights.length;
    expect(cases).toBe(1 + n + n ** 2 + n ** 3);
  });
});

const ROWS = { type: "stored-row" } as const;
const DECLARATIONS = {
  none: { type: "none" },
  ownListing: { type: "count", basis: "own-listing", unit: ROWS },
  statedTotal: {
    type: "count",
    basis: "publisher-stated",
    statement: { type: "stated-total" },
    unit: ROWS,
  },
  searchResults: {
    type: "count",
    basis: "publisher-stated",
    statement: { type: "search-results" },
    unit: ROWS,
  },
  derivedSum: {
    type: "count",
    basis: "publisher-stated",
    statement: { type: "derived", arithmetic: "sum" },
    unit: ROWS,
  },
  derivedDifference: {
    type: "count",
    basis: "publisher-stated",
    statement: { type: "derived", arithmetic: "difference" },
    unit: ROWS,
  },
  otherUnit: {
    type: "count",
    basis: "publisher-stated",
    statement: { type: "stated-total" },
    unit: { type: "other", counts: "decisions, not stored rows" },
  },
} as const satisfies Record<string, PublisherTotalDeclaration>;

/** Every age a count is read at: fresh, the window's edge, skew. */
const countAges = [
  0,
  COVERAGE_COUNT_FRESH_WITHIN_MS,
  COVERAGE_COUNT_FRESH_WITHIN_MS + 1,
  -COVERAGE_CLOCK_SKEW_MS,
  -COVERAGE_CLOCK_SKEW_MS - 1,
] as const;

const READS = [
  { state: "read" },
  { state: "not-recorded" },
  { state: "unreadable", since: ago(DAY_IN_MS) },
] as const satisfies readonly CaseLawPublishedTotalRead[];

type CompletenessCase = {
  health: CaseLawSourceHealth;
  snapshot: boolean;
  declaration: PublisherTotalDeclaration;
  origin: (typeof SOURCE_TOTAL_ORIGIN)[keyof typeof SOURCE_TOTAL_ORIGIN] | null;
  reported: number;
  reportedAgeMs: number;
  stored: number | null;
  storedAgeMs: number;
  read: CaseLawPublishedTotalRead;
  /** Defaults to every closed month compared and all listed decisions held. */
  reconciliation?: SourceReconciliation;
};

const completenessOf = (c: CompletenessCase) =>
  caseLawSourceCompleteness({
    edition: c.snapshot ? SNAPSHOT : LIVE,
    health: c.health,
    publisherTotal: c.declaration,
    reportedTotal: c.origin === null ? null : c.reported,
    reportedTotalAsOf: c.origin === null ? null : ago(c.reportedAgeMs),
    reportedTotalOrigin: c.origin,
    publishedTotalRead: c.read,
    storedTotal: c.stored,
    storedTotalAsOf: c.stored === null ? null : ago(c.storedAgeMs),
    reconciliation: c.reconciliation ?? { type: "whole", missing: 0 },
    now: NOW,
  });

/** The completeness rule restated independently of the code, as the oracle. */
const expectedCompleteness = (
  c: CompletenessCase,
): {
  state: CaseLawSourceCompleteness["state"];
  reasons: CaseLawCompletenessReason["type"][];
} => {
  const unreadable =
    c.read.state === "unreadable"
      ? [CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE]
      : [];
  if (
    c.origin === null ||
    c.reported === 0 ||
    (c.declaration.type === "none" && c.origin !== SOURCE_TOTAL_ORIGIN.OPERATOR)
  ) {
    return { state: "not-measured-yet", reasons: unreadable };
  }
  if (c.stored === null) {
    return { state: "not-counted-yet", reasons: unreadable };
  }
  const ownListing =
    c.declaration.type === "count" && c.declaration.basis === "own-listing";
  const listed = c.origin === SOURCE_TOTAL_ORIGIN.LISTING_CENSUS || ownListing;
  const publisherOrListing = listed ? "listing" : "publisher";
  const by =
    c.origin === SOURCE_TOTAL_ORIGIN.OPERATOR ? "operator" : publisherOrListing;
  const searchResults =
    c.declaration.type === "count" &&
    c.declaration.basis === "publisher-stated" &&
    c.declaration.statement.type === "search-results";
  const stale = (ageMs: number) => ageMs > 3 * DAY_IN_MS || ageMs < 0;
  const reasons = [
    ...(by === "listing" ? [CASE_LAW_COMPLETENESS_REASON.SELF_MEASURED] : []),
    ...(by === "operator"
      ? [CASE_LAW_COMPLETENESS_REASON.OPERATOR_STATED]
      : []),
    ...(c.snapshot ? [CASE_LAW_COMPLETENESS_REASON.SNAPSHOT_DENOMINATOR] : []),
    ...(c.declaration.type === "count" && c.declaration.unit.type === "other"
      ? [CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER]
      : []),
    ...((by === "listing" || (by === "publisher" && searchResults)) &&
    c.reported % 1000 === 0
      ? [CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT]
      : []),
    ...(c.stored > c.reported
      ? [CASE_LAW_COMPLETENESS_REASON.HELD_EXCEEDS_PUBLISHED]
      : []),
    ...(stale(c.storedAgeMs)
      ? [CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE]
      : []),
    ...(stale(c.reportedAgeMs)
      ? [CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_STALE]
      : []),
    ...unreadable,
    ...(!c.snapshot &&
    c.origin === SOURCE_TOTAL_ORIGIN.ADAPTER_POLL &&
    c.declaration.type === "count" &&
    c.declaration.basis === "publisher-stated" &&
    c.declaration.unit.type === "stored-row" &&
    c.read.state === "not-recorded"
      ? [CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_READ_NOT_RECORDED]
      : []),
    ...(c.health.state !== CASE_LAW_COVERAGE_HEALTH.CURRENT && !c.snapshot
      ? [CASE_LAW_COMPLETENESS_REASON.UPDATES_NOT_CURRENT]
      : []),
  ];
  if (reasons.length > 0) {
    return { state: "unverified", reasons };
  }
  return {
    state: c.stored < c.reported ? "incomplete" : "complete",
    reasons: [],
  };
};

const reasonTypes = (verdict: CaseLawSourceCompleteness) =>
  "reasons" in verdict
    ? verdict.reasons.map((reason: CaseLawCompletenessReason) => reason.type)
    : [];

describe("source completeness truth table", () => {
  test("every combination of health, edition, declaration, origin, counts, ages and read reads as the rule states", () => {
    const origins = [null, ...Object.values(SOURCE_TOTAL_ORIGIN)] as const;
    let cases = 0;
    for (const health of Object.values(HEALTH_CASES)) {
      for (const snapshot of [false, true]) {
        for (const declaration of Object.values(DECLARATIONS)) {
          for (const origin of origins) {
            for (const reported of [0, 999, 1000, 1001]) {
              for (const reportedAgeMs of countAges) {
                for (const stored of [null, 0, 999, 1000, 1001]) {
                  for (const storedAgeMs of countAges) {
                    for (const read of READS) {
                      const c = {
                        health,
                        snapshot,
                        declaration,
                        origin,
                        reported,
                        reportedAgeMs,
                        stored,
                        storedAgeMs,
                        read,
                      };
                      const verdict = completenessOf(c);
                      const expected = expectedCompleteness(c);
                      expect(verdict.state).toBe(expected.state);
                      expect(reasonTypes(verdict)).toEqual(expected.reasons);
                      // Complete never rests on a zero, a stale or future
                      // count, or a source that is not current.
                      if (verdict.state === "complete") {
                        expect(verdict.stored).toBeGreaterThan(0);
                        expect(verdict.reported).toBe(verdict.stored);
                        expect(health.state).toBe(
                          CASE_LAW_COVERAGE_HEALTH.CURRENT,
                        );
                        expect(storedAgeMs).toBeGreaterThanOrEqual(0);
                        expect(storedAgeMs).toBeLessThanOrEqual(
                          COVERAGE_COUNT_FRESH_WITHIN_MS,
                        );
                        expect(reportedAgeMs).toBeLessThanOrEqual(
                          COVERAGE_COUNT_FRESH_WITHIN_MS,
                        );
                        expect(reportedAgeMs).toBeGreaterThanOrEqual(0);
                      }
                      cases += 1;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(cases).toBe(
      HEALTH_CASE_KEYS.length *
        2 *
        Object.keys(DECLARATIONS).length *
        origins.length *
        4 *
        countAges.length *
        5 *
        countAges.length *
        READS.length,
    );
  });
});

describe("source completeness", () => {
  /** A current source whose publisher states its holding, both counts fresh. */
  const measured = {
    health: HEALTH_CASES.current,
    snapshot: false,
    declaration: DECLARATIONS.statedTotal,
    origin: SOURCE_TOTAL_ORIGIN.ADAPTER_POLL,
    reported: 1001,
    reportedAgeMs: 0,
    stored: 1001,
    storedAgeMs: 0,
    read: { state: "read" },
  } as const satisfies CompletenessCase;

  test("complete carries both counts, who stated the total and how", () => {
    expect(completenessOf(measured)).toEqual({
      state: "complete",
      stored: 1001,
      storedAsOf: NOW.toISOString(),
      reported: 1001,
      reportedAsOf: NOW.toISOString(),
      reportedBy: CASE_LAW_TOTAL_REPORTER.PUBLISHER,
      publisherStatement: { type: "stated-total" },
    });
    expect(
      completenessOf({
        ...measured,
        declaration: DECLARATIONS.derivedDifference,
      }),
    ).toMatchObject({
      state: "complete",
      publisherStatement: { type: "derived", arithmetic: "difference" },
    });
  });

  test.each([999, 1001])(
    "requires a recorded publisher read when %d decisions are held",
    (stored) => {
      const verdict = completenessOf({
        ...measured,
        stored,
        read: { state: "not-recorded" },
      });
      expect(verdict).toMatchObject({
        state: "unverified",
        stored,
        reported: measured.reported,
        reasons: [
          {
            type: CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_READ_NOT_RECORDED,
          },
        ],
      });
      expect(completenessOf({ ...measured, stored }).state).toBe(
        stored === measured.reported ? "complete" : "incomplete",
      );
    },
  );

  test("a publisher total of zero is no measurement, held zero is never complete", () => {
    expect(completenessOf({ ...measured, reported: 0, stored: 0 }).state).toBe(
      "not-measured-yet",
    );
    expect(completenessOf({ ...measured, stored: 0 })).toMatchObject({
      state: "incomplete",
      missing: 1001,
    });
  });

  test("a round figure is flagged on a listing or a search count, never on a stated holding", () => {
    const round = { ...measured, reported: 12_000, stored: 12_000 };
    expect(completenessOf(round).state).toBe("complete");
    expect(
      reasonTypes(
        completenessOf({ ...round, declaration: DECLARATIONS.searchResults }),
      ),
    ).toEqual([CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT]);
    expect(
      reasonTypes(
        completenessOf({ ...round, declaration: DECLARATIONS.ownListing }),
      ),
    ).toEqual([
      CASE_LAW_COMPLETENESS_REASON.SELF_MEASURED,
      CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT,
    ]);
  });

  test("a legacy row on a source that now declares no total is not measured; one recorded by hand stands", () => {
    expect(
      completenessOf({ ...measured, declaration: DECLARATIONS.none }).state,
    ).toBe("not-measured-yet");
    expect(
      reasonTypes(
        completenessOf({
          ...measured,
          declaration: DECLARATIONS.none,
          origin: SOURCE_TOTAL_ORIGIN.OPERATOR,
        }),
      ),
    ).toEqual([CASE_LAW_COMPLETENESS_REASON.OPERATOR_STATED]);
  });

  test("a source that is not current is never complete", () => {
    expect(
      reasonTypes(
        completenessOf({ ...measured, health: HEALTH_CASES.failingFresh }),
      ),
    ).toEqual([CASE_LAW_COMPLETENESS_REASON.UPDATES_NOT_CURRENT]);
  });

  test("stale and future counts each carry their own date", () => {
    const storedAgeMs = COVERAGE_COUNT_FRESH_WITHIN_MS + 1;
    const reportedAgeMs = -1;
    expect(
      completenessOf({ ...measured, storedAgeMs, reportedAgeMs }),
    ).toMatchObject({
      state: "unverified",
      reasons: [
        {
          type: CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE,
          asOf: ago(storedAgeMs).toISOString(),
        },
        {
          type: CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_STALE,
          asOf: ago(reportedAgeMs).toISOString(),
        },
      ],
    });
  });

  test("known reconciliation gaps rule out completeness even when the totals match", () => {
    expect(completenessOf(measured).state).toBe("complete");
    expect(
      completenessOf({
        ...measured,
        reconciliation: { type: "whole", missing: 30 },
      }),
    ).toMatchObject({
      state: "incomplete",
      stored: measured.stored,
      reported: measured.reported,
      missing: 30,
    });
    expect(
      completenessOf({
        ...measured,
        stored: 950,
        reconciliation: { type: "partial", missing: 30 },
      }),
    ).toMatchObject({ state: "incomplete", missing: 51 });
  });

  test("equal totals require comparison of every closed publication month", () => {
    for (const reconciliation of [
      { type: "none" },
      { type: "partial", missing: 0 },
    ] as const) {
      expect(completenessOf({ ...measured, reconciliation })).toMatchObject({
        state: "unverified",
        reasons: [{ type: CASE_LAW_COMPLETENESS_REASON.NOT_RECONCILED }],
        stored: measured.stored,
        reported: measured.reported,
      });
      expect(
        completenessOf({ ...measured, stored: 950, reconciliation }),
      ).toMatchObject({ state: "incomplete" });
      const storedAgeMs = COVERAGE_COUNT_FRESH_WITHIN_MS + 1;
      expect(
        completenessOf({ ...measured, storedAgeMs, reconciliation }),
      ).toMatchObject({
        state: "unverified",
        reasons: [
          { type: CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE },
          { type: CASE_LAW_COMPLETENESS_REASON.NOT_RECONCILED },
        ],
      });
    }
  });

  test("the publication ledger is whole only when no closed month has an open slice", () => {
    const summary = { missing: 0, shortSlices: 0, unlistedSlices: 0 };
    const reconciled = {
      type: "reconciled",
      basis: PUBLICATION_COVERAGE_BASIS,
      years: [],
    } as const;
    expect(sourceReconciliationOf({ ...reconciled, summary })).toEqual({
      type: "whole",
      missing: 0,
    });
    // A year-prefix ledger holds only the slices walked so far: a year never
    // walked has no row, so nothing open is not the whole listing.
    expect(
      sourceReconciliationOf({ type: "reconciled", years: [], summary }),
    ).toEqual({ type: "partial", missing: 0 });
    for (const open of [
      { unlistedSlices: 1 },
      { notYetSurveyedSlices: 1 },
      { provedWithIncompleteRecheck: 1 },
    ]) {
      expect(
        sourceReconciliationOf({
          ...reconciled,
          summary: { ...summary, ...open },
        }).type,
      ).toBe("partial");
    }
    expect(
      sourceReconciliationOf({ type: "not_reconciled", reason: "none" }),
    ).toEqual({ type: "none" });
  });

  test("a source with nothing to compare yet still says since when its publisher cannot be read", () => {
    const since = ago(DAY_IN_MS);
    const unreadable = [
      {
        type: CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE,
        since: since.toISOString(),
      },
    ];
    const read = { state: "unreadable", since } as const;
    expect(completenessOf({ ...measured, origin: null, read })).toEqual({
      state: "not-measured-yet",
      reasons: unreadable,
    });
    expect(completenessOf({ ...measured, stored: null, read })).toEqual({
      state: "not-counted-yet",
      reasons: unreadable,
    });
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

describe("country completeness", () => {
  const complete = (n: number) =>
    ({
      state: "complete",
      stored: n,
      storedAsOf: NOW.toISOString(),
      reported: n,
      reportedAsOf: NOW.toISOString(),
      reportedBy: CASE_LAW_TOTAL_REPORTER.PUBLISHER,
      publisherStatement: { type: "stated-total" },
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
