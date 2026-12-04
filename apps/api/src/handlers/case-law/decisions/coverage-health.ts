import { panic } from "better-result";

import {
  ADAPTER_SCHEDULE,
  type AdapterEdition,
  type AdapterSchedule,
  type PublisherTotalDeclaration,
  type PublisherTotalStatement,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { SOURCE_TOTAL_BASIS } from "@stll/case-law-ingestion-core/ingestion-types";
import { compareCodeUnit } from "@stll/collation";
import { DAY_IN_MS } from "@stll/time";

import { SOURCE_TOTAL_ORIGIN } from "@/api/db/schema";
import type { SourceTotalOrigin } from "@/api/db/schema";
import {
  adapterParkOf,
  type SourceFailureRuns,
} from "@/api/handlers/case-law/ingestion/adapter-park";

/**
 * How current a source is, and how complete it is, as named states.
 *
 * Both are derived here and nowhere else, so the page, the tests and any
 * later reader agree on what "stalled" and "measured" mean. Booleans were
 * the alternative and they cannot carry the distinctions that matter: a
 * court that syncs on time and finds nothing is current, a source switched
 * off on purpose is not the same as one that stopped answering, and a
 * completeness nobody has ever measured is not a completeness of zero.
 */

export const CASE_LAW_COVERAGE_HEALTH = {
  /** Synced within `COVERAGE_CURRENT_WITHIN_MS`. */
  CURRENT: "current",
  /** Last sync is past `current` but within `COVERAGE_DELAYED_WITHIN_MS`. */
  DELAYED: "delayed",
  /** Last sync is older than `COVERAGE_DELAYED_WITHIN_MS`. */
  STALLED: "stalled",
  /** The source is switched off; nothing is expected to arrive. */
  DISABLED: "disabled",
  /**
   * The source reads one fixed publisher release; nothing newer can arrive,
   * so its currency is the release's date, never the last run.
   */
  SNAPSHOT: "snapshot",
  /**
   * The source has never recorded a sync, or its sync is stamped ahead of
   * now past clock skew, so there is nothing to judge.
   */
  UNKNOWN: "unknown",
  /**
   * The source's latest `FAILING_MIN_ATTEMPTS` attempts all ended without
   * completing: failed, or timed out.
   */
  FAILING: "failing",
  /**
   * The run of failures is long enough that the source now asks the
   * publisher once a day ({@link adapterParkOf}).
   */
  PARKED: "parked",
  /**
   * Ingestion as a whole runs, but nothing has asked this standing source for
   * `COVERAGE_INGESTION_SILENT_AFTER_MS`: it is not scheduled, which is a
   * different remedy from a source asked and failing. A source whose cycles
   * run on request never reads so.
   */
  NOT_RUN: "not-run",
} as const;

type CaseLawCoverageHealth =
  (typeof CASE_LAW_COVERAGE_HEALTH)[keyof typeof CASE_LAW_COVERAGE_HEALTH];

/**
 * A country's headline: a failing, parked or unscheduled source is weighed by
 * its last sync.
 */
export type CaseLawCountryHealth = Exclude<
  CaseLawCoverageHealth,
  | typeof CASE_LAW_COVERAGE_HEALTH.FAILING
  | typeof CASE_LAW_COVERAGE_HEALTH.PARKED
  | typeof CASE_LAW_COVERAGE_HEALTH.NOT_RUN
>;

/**
 * One source's health with what it speaks for: the sync a timed state is
 * measured from, and when a failing source began to fail.
 */
export type CaseLawSourceHealth =
  | {
      state:
        | typeof CASE_LAW_COVERAGE_HEALTH.CURRENT
        | typeof CASE_LAW_COVERAGE_HEALTH.DELAYED
        | typeof CASE_LAW_COVERAGE_HEALTH.STALLED;
      /** ISO 8601. */
      lastSyncAt: string;
    }
  | {
      state: typeof CASE_LAW_COVERAGE_HEALTH.FAILING;
      /** The first failed attempt of the run. ISO 8601. */
      since: string;
      /**
       * Attempts in a row that failed or timed out, counted up to 1000; a
       * paused attempt is not one.
       */
      failedAttempts: number;
      /** The last successful sync, ISO 8601; null when there was none. */
      lastSyncAt: string | null;
    }
  | {
      state: typeof CASE_LAW_COVERAGE_HEALTH.PARKED;
      /** The first failed attempt of the run. ISO 8601. */
      since: string;
      /** When the source next asks the publisher. ISO 8601. */
      nextAttemptAt: string;
      /** The last successful sync, ISO 8601; null when there was none. */
      lastSyncAt: string | null;
    }
  | {
      state: typeof CASE_LAW_COVERAGE_HEALTH.NOT_RUN;
      /** The source's last attempt, ISO 8601; null when it was never asked. */
      lastAttemptAt: string | null;
      /** The last successful sync, ISO 8601; null when there was none. */
      lastSyncAt: string | null;
    }
  | {
      state:
        | typeof CASE_LAW_COVERAGE_HEALTH.DISABLED
        | typeof CASE_LAW_COVERAGE_HEALTH.SNAPSHOT
        | typeof CASE_LAW_COVERAGE_HEALTH.UNKNOWN;
    };

/**
 * How recently a source must have synced to read as current.
 *
 * Measured from the sync, never from what the sync found: most courts publish
 * nothing on most days, so "no new decisions" is the ordinary case and using
 * it as the signal would mark every quiet court as broken. Two plain
 * 24-hour days rather than calendar days, so a DST boundary cannot move the
 * threshold.
 */
export const COVERAGE_CURRENT_WITHIN_MS = 2 * DAY_IN_MS;

/** Past `current`, how long a source may lag before it reads as stalled. */
export const COVERAGE_DELAYED_WITHIN_MS = 7 * DAY_IN_MS;

/**
 * How far ahead of now a stored instant may be and still be read: clock skew
 * between hosts. Past it the instant is no observation of anything, so a
 * sync reads as nothing to judge and a count as stale.
 */
export const COVERAGE_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Failed attempts in a row before a source reads as failing. One or two after
 * a success are a transient the next attempt usually clears, and change
 * nothing visible.
 */
export const FAILING_MIN_ATTEMPTS = 3;

type SourceHealthRead = {
  /** `case_law_sources.enabled`. */
  enabled: boolean;
  /** What the adapter's manifest declares it reads. */
  edition: AdapterEdition;
  /** How the adapter's manifest declares its cycles are started. */
  schedule: AdapterSchedule;
  /** `case_law_sources.last_sync_at`; null before the first run. */
  lastSyncAt: Date | null;
  /**
   * The failure runs the source's latest attempt ends, from its ingestion
   * events; null when its latest attempt completed. A paused attempt is
   * skipped (`case_law_source_failure_runs`).
   */
  failureRun: SourceFailureRuns | null;
  /** The source's latest ingestion event, whatever its status; null if none. */
  lastAttemptAt: Date | null;
  /** The latest ingestion event of any shown source; null if none. */
  lastEventAt: Date | null;
  /** The instant the windows are measured back from. */
  now: Date;
};

/**
 * How long ago a sync was, as the timed states read it. A sync stamped ahead
 * of `now` within clock skew has just run; further ahead it is no sync.
 */
const syncedState = (lastSyncAt: Date, now: Date) => {
  const elapsedMs = now.getTime() - lastSyncAt.getTime();
  if (elapsedMs < -COVERAGE_CLOCK_SKEW_MS) {
    return CASE_LAW_COVERAGE_HEALTH.UNKNOWN;
  }
  if (elapsedMs <= COVERAGE_CURRENT_WITHIN_MS) {
    return CASE_LAW_COVERAGE_HEALTH.CURRENT;
  }
  if (elapsedMs <= COVERAGE_DELAYED_WITHIN_MS) {
    return CASE_LAW_COVERAGE_HEALTH.DELAYED;
  }
  return CASE_LAW_COVERAGE_HEALTH.STALLED;
};

/**
 * Whether ingestion as a whole runs while this standing source has not been
 * asked within the silence bound. While nothing runs at all, the page states
 * that once and no source is singled out. A source run on request records
 * nothing between requests, so silence says nothing about it.
 */
const sourceNotRun = ({
  schedule,
  lastAttemptAt,
  lastEventAt,
  now,
}: Pick<
  SourceHealthRead,
  "schedule" | "lastAttemptAt" | "lastEventAt" | "now"
>) => {
  switch (schedule) {
    case ADAPTER_SCHEDULE.ON_REQUEST:
      return false;
    case ADAPTER_SCHEDULE.STANDING:
      return (
        caseLawIngestionRun({ lastEventAt, now }).state === "running" &&
        (lastAttemptAt === null || !recentlyObserved(lastAttemptAt, now))
      );
    default:
      schedule satisfies never;
      return panic("Unhandled adapter schedule");
  }
};

/**
 * A source's health. A standing source nothing asks while ingestion runs is
 * not run, whatever its last attempts said. The latest attempts are read
 * apart from the last sync, by their status alone: a cycle that stores a page
 * and then fails or times out still advances the sync time, so a source whose
 * latest attempts all end so is never "current" on the strength of it.
 */
export const caseLawSourceHealth = ({
  edition,
  schedule,
  enabled,
  failureRun,
  lastAttemptAt,
  lastEventAt,
  lastSyncAt,
  now,
}: SourceHealthRead): CaseLawSourceHealth => {
  if (!enabled) {
    return { state: CASE_LAW_COVERAGE_HEALTH.DISABLED };
  }
  switch (edition.type) {
    case "snapshot":
      return { state: CASE_LAW_COVERAGE_HEALTH.SNAPSHOT };
    case "live":
      break;
    default:
      edition satisfies never;
      return panic("Unhandled adapter edition");
  }
  const lastSync = lastSyncAt?.toISOString() ?? null;
  if (sourceNotRun({ schedule, lastAttemptAt, lastEventAt, now })) {
    return {
      state: CASE_LAW_COVERAGE_HEALTH.NOT_RUN,
      lastAttemptAt: lastAttemptAt?.toISOString() ?? null,
      lastSyncAt: lastSync,
    };
  }
  if (failureRun !== null && failureRun.failedCycles >= FAILING_MIN_ATTEMPTS) {
    const since = new Date(failureRun.failingSinceMs).toISOString();
    const park = adapterParkOf(failureRun.park, now.getTime());
    return park === null
      ? {
          state: CASE_LAW_COVERAGE_HEALTH.FAILING,
          since,
          failedAttempts: failureRun.failedCycles,
          lastSyncAt: lastSync,
        }
      : {
          state: CASE_LAW_COVERAGE_HEALTH.PARKED,
          since,
          nextAttemptAt: new Date(park.untilMs).toISOString(),
          lastSyncAt: lastSync,
        };
  }
  if (lastSyncAt === null) {
    return { state: CASE_LAW_COVERAGE_HEALTH.UNKNOWN };
  }
  const state = syncedState(lastSyncAt, now);
  return state === CASE_LAW_COVERAGE_HEALTH.UNKNOWN
    ? { state }
    : { state, lastSyncAt: lastSyncAt.toISOString() };
};

/**
 * How long ingestion may record nothing at all before the page says it is not
 * running, and one source nothing while the rest run before it reads not run.
 * Every running worker records an event per source each day, a parked
 * source's daily attempt included.
 */
export const COVERAGE_INGESTION_SILENT_AFTER_MS = 2 * DAY_IN_MS;

/**
 * Whether an event happened within the silence bound. One stamped ahead of
 * now past clock skew observed nothing, so it shows no activity.
 */
const recentlyObserved = (at: Date, now: Date) => {
  const ageMs = now.getTime() - at.getTime();
  return (
    ageMs >= -COVERAGE_CLOCK_SKEW_MS &&
    ageMs <= COVERAGE_INGESTION_SILENT_AFTER_MS
  );
};

/**
 * Whether ingestion is reaching the sources at all, stated once for the
 * whole page. While it is not, no source can read current either: a sync
 * writes an event, so none is within the current window.
 */
export type CaseLawIngestionRun =
  | { state: "running" }
  | {
      state: "not-running";
      /** The latest event of any source, ISO 8601; null when there is none. */
      lastEventAt: string | null;
    };

export const caseLawIngestionRun = ({
  lastEventAt,
  now,
}: {
  /** `max(finished_at)` over every source's ingestion events. */
  lastEventAt: Date | null;
  now: Date;
}): CaseLawIngestionRun =>
  lastEventAt !== null && recentlyObserved(lastEventAt, now)
    ? { state: "running" }
    : {
        state: "not-running",
        lastEventAt: lastEventAt?.toISOString() ?? null,
      };

/**
 * The share of a country's decisions that must sit in stalled sources for
 * the country itself to read as stalled: more than half. Red means "do not
 * rely on this being current", which is a claim about most of the corpus,
 * never about one feed.
 */
const COUNTRY_STALLED_MAJORITY = { numerator: 1, denominator: 2 } as const;

type CountrySourceRead = {
  health: CaseLawSourceHealth;
  /** Searchable decisions the source holds: its weight in the headline. */
  publishedDecisions: number;
};

/**
 * How a source expected to update weighs in its country's headline, and the
 * sync it speaks for; null for a source nothing is expected from (switched
 * off, or a fixed release). A failing, parked or unscheduled source is never
 * current, whatever its last sync, and one never synced weighs as stalled.
 */
const countryWeighing = (
  health: CaseLawSourceHealth,
  now: Date,
): { lastSyncAt: string | null; state: CaseLawCountryHealth } | null => {
  switch (health.state) {
    case CASE_LAW_COVERAGE_HEALTH.CURRENT:
    case CASE_LAW_COVERAGE_HEALTH.DELAYED:
    case CASE_LAW_COVERAGE_HEALTH.STALLED:
      return { lastSyncAt: health.lastSyncAt, state: health.state };
    case CASE_LAW_COVERAGE_HEALTH.FAILING:
    case CASE_LAW_COVERAGE_HEALTH.PARKED:
    case CASE_LAW_COVERAGE_HEALTH.NOT_RUN:
      return {
        lastSyncAt: health.lastSyncAt,
        state:
          health.lastSyncAt === null ||
          syncedState(new Date(health.lastSyncAt), now) !==
            CASE_LAW_COVERAGE_HEALTH.CURRENT
            ? CASE_LAW_COVERAGE_HEALTH.STALLED
            : CASE_LAW_COVERAGE_HEALTH.DELAYED,
      };
    case CASE_LAW_COVERAGE_HEALTH.UNKNOWN:
      return { lastSyncAt: null, state: CASE_LAW_COVERAGE_HEALTH.UNKNOWN };
    case CASE_LAW_COVERAGE_HEALTH.DISABLED:
    case CASE_LAW_COVERAGE_HEALTH.SNAPSHOT:
      return null;
    default:
      health satisfies never;
      return panic("Unhandled case-law source health");
  }
};

/** One country's headline: its state and the instant that state speaks for. */
type CaseLawCountryFreshness = {
  health: CaseLawCountryHealth;
  /**
   * The oldest last sync among the sources expected to update, ISO 8601;
   * null when none of them has synced. A country is current only when every
   * one of them is, so this is within the current window whenever the
   * country reads current.
   */
  syncedAt: string | null;
};

const exceeds = (
  part: number,
  whole: number,
  share: { numerator: number; denominator: number },
) => part * share.denominator > whole * share.numerator;

/**
 * A country with no source expected to update. A fixed release is no fault,
 * so it outranks a source switched off; a country whose every source is
 * switched off is `disabled`, and one with no sources `unknown`.
 */
const unexpectedCountryHealth = (
  sources: readonly CountrySourceRead[],
): CaseLawCountryHealth => {
  if (sources.length === 0) {
    return CASE_LAW_COVERAGE_HEALTH.UNKNOWN;
  }
  return sources.some(
    ({ health }) => health.state === CASE_LAW_COVERAGE_HEALTH.SNAPSHOT,
  )
    ? CASE_LAW_COVERAGE_HEALTH.SNAPSHOT
    : CASE_LAW_COVERAGE_HEALTH.DISABLED;
};

/**
 * One country's headline from the sources expected to update: every enabled
 * source that reads a live publisher.
 *
 * - current only when every one of them is current: a failing, parked,
 *   not run, stalled, delayed or never-synced source is an exception, however
 *   few decisions it holds;
 * - otherwise `unknown` when none of them has synced or failed yet;
 * - otherwise stalled when sources holding more than half the decisions are
 *   stalled (a failing source by its last sync, one never synced as stalled);
 * - otherwise delayed.
 *
 * A source switched off and a fixed release are stated with their own state
 * and take no part: the country is never current by their absence, and reads
 * `snapshot` or `disabled` only when it has no source expected to update.
 * When every source expected to update holds nothing yet (a corpus still
 * being loaded), each counts once, so a country is never judged on an empty
 * weight.
 */
export const caseLawCountryFreshness = (
  sources: readonly CountrySourceRead[],
  now: Date,
): CaseLawCountryFreshness => {
  const judged = sources.flatMap(({ health, publishedDecisions }) => {
    const weighing = countryWeighing(health, now);
    return weighing === null
      ? []
      : [
          {
            health: weighing.state,
            lastSyncAt: weighing.lastSyncAt,
            publishedDecisions,
          },
        ];
  });
  if (judged.length === 0) {
    return { health: unexpectedCountryHealth(sources), syncedAt: null };
  }

  // ISO 8601 UTC instants compare correctly as strings.
  const syncedAt =
    judged
      .flatMap(({ lastSyncAt }) => (lastSyncAt === null ? [] : [lastSyncAt]))
      .toSorted(compareCodeUnit)
      .at(0) ?? null;
  if (
    judged.every(({ health }) => health === CASE_LAW_COVERAGE_HEALTH.CURRENT)
  ) {
    return { health: CASE_LAW_COVERAGE_HEALTH.CURRENT, syncedAt };
  }
  // Nothing expected has synced or failed yet: nothing to judge.
  if (
    judged.every(({ health }) => health === CASE_LAW_COVERAGE_HEALTH.UNKNOWN)
  ) {
    return { health: CASE_LAW_COVERAGE_HEALTH.UNKNOWN, syncedAt: null };
  }

  const unweighted = judged.every(
    ({ publishedDecisions }) => publishedDecisions === 0,
  );
  let total = 0;
  let stalled = 0;
  for (const source of judged) {
    const weight = unweighted ? 1 : source.publishedDecisions;
    total += weight;
    if (
      source.health === CASE_LAW_COVERAGE_HEALTH.STALLED ||
      source.health === CASE_LAW_COVERAGE_HEALTH.UNKNOWN
    ) {
      stalled += weight;
    }
  }
  return {
    health: exceeds(stalled, total, COUNTRY_STALLED_MAJORITY)
      ? CASE_LAW_COVERAGE_HEALTH.STALLED
      : CASE_LAW_COVERAGE_HEALTH.DELAYED,
    syncedAt,
  };
};

/** Who stated the publisher's total. */
export const CASE_LAW_TOTAL_REPORTER = {
  /** Read from the publisher's own count endpoint. */
  PUBLISHER: "publisher",
  /**
   * Summed from the publisher's own listing, slice by slice, where the
   * publisher states no total: the publisher's items, counted by us.
   */
  LISTING: "listing",
  /** Recorded by hand where the publisher exposes no count. */
  OPERATOR: "operator",
} as const;

type CaseLawTotalReporter =
  (typeof CASE_LAW_TOTAL_REPORTER)[keyof typeof CASE_LAW_TOTAL_REPORTER];

/** The one mapping from a stored total's origin to who stated it. */
const caseLawTotalReporterOf = (
  origin: SourceTotalOrigin,
): CaseLawTotalReporter => {
  switch (origin) {
    case SOURCE_TOTAL_ORIGIN.ADAPTER_POLL:
      return CASE_LAW_TOTAL_REPORTER.PUBLISHER;
    case SOURCE_TOTAL_ORIGIN.LISTING_CENSUS:
      return CASE_LAW_TOTAL_REPORTER.LISTING;
    case SOURCE_TOTAL_ORIGIN.OPERATOR:
      return CASE_LAW_TOTAL_REPORTER.OPERATOR;
    default:
      origin satisfies never;
      return panic("Unhandled source total origin");
  }
};

/**
 * How recently both counts, ours and the publisher's, must have been taken
 * for a completeness to be stated from them. Past this the ratio is still
 * shown, with the date of the older count: an old count is a fact worth
 * stating, not a number to present as today's. Our count is refreshed inside
 * every ingestion cycle and the publisher's by the total poll, whose ask
 * bound is derived from this one.
 */
export const COVERAGE_COUNT_FRESH_WITHIN_MS = 3 * DAY_IN_MS;

/**
 * A count we take from a listing or a search answer that is a whole multiple
 * of this reads as one the query may have capped (a page or window limit),
 * never as a holding; it is shown, but not trusted as the denominator. A
 * total the publisher states as its holding is round by chance and is never
 * flagged.
 */
const COVERAGE_ROUND_TOTAL_MULTIPLE = 1000;

/** Why a ratio is shown but not stated as complete or incomplete. */
export const CASE_LAW_COMPLETENESS_REASON = {
  /** The total is the length of the source's own listing, counted by us. */
  SELF_MEASURED: "self-measured",
  /** The total belongs to the fixed release the source reads. */
  SNAPSHOT_DENOMINATOR: "snapshot-denominator",
  /** The total was recorded by hand. */
  OPERATOR_STATED: "operator-stated",
  /** The total is a round figure the publisher's query may have capped. */
  WINDOW_SUSPECT: "window-suspect",
  /** More decisions are held than the total says exist. */
  HELD_EXCEEDS_PUBLISHED: "held-exceeds-published",
  /** The adapter declares that its publisher counts another unit. */
  UNITS_DIFFER: "units-differ",
  /** The corpus count is older than its freshness window. */
  HELD_COUNT_STALE: "held-count-stale",
  /** The publisher's total is older than its freshness window. */
  PUBLISHED_COUNT_STALE: "published-count-stale",
  /** The latest attempts to read the publisher's total failed. */
  PUBLISHED_COUNT_UNREADABLE: "published-count-unreadable",
  /** The source is not current, so its counts say nothing about today. */
  UPDATES_NOT_CURRENT: "updates-not-current",
} as const;

export type CaseLawCompletenessReason =
  | {
      type:
        | typeof CASE_LAW_COMPLETENESS_REASON.SELF_MEASURED
        | typeof CASE_LAW_COMPLETENESS_REASON.SNAPSHOT_DENOMINATOR
        | typeof CASE_LAW_COMPLETENESS_REASON.OPERATOR_STATED
        | typeof CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT
        | typeof CASE_LAW_COMPLETENESS_REASON.HELD_EXCEEDS_PUBLISHED
        | typeof CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER
        | typeof CASE_LAW_COMPLETENESS_REASON.UPDATES_NOT_CURRENT;
    }
  | {
      type:
        | typeof CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE
        | typeof CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_STALE;
      /** When the stale count was taken. ISO 8601. */
      asOf: string;
    }
  | {
      type: typeof CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE;
      /** The first failed read of the current run. ISO 8601. */
      since: string;
    };

/**
 * The numbers a completeness is computed from, and when each was observed.
 *
 * Both as-of instants travel with the pair because the two are observed
 * independently and can be far apart: the corpus is counted inside the
 * ingestion cycle, the publisher's total whenever it is polled. A ratio whose
 * halves were observed apart is still worth showing, but not without saying
 * so.
 */
type CaseLawCompletenessMeasurement = {
  /**
   * Decisions the corpus holds for this source, including identities the
   * publisher listed whose document has not arrived yet. That population is
   * the one the publisher's own total describes; it is deliberately NOT the
   * searchable count, which excludes those rows.
   */
  stored: number;
  /** When the corpus was last counted for this source. ISO 8601. */
  storedAsOf: string;
  /** What the publisher says it holds. */
  reported: number;
  /** When `reported` was observed. ISO 8601. */
  reportedAsOf: string;
  reportedBy: CaseLawTotalReporter;
  /**
   * How the publisher states the number, as its adapter declares: its
   * holding, a search's hit count, or our sum or difference of counts it
   * states. Null when the publisher did not state it.
   */
  publisherStatement: PublisherTotalStatement | null;
};

/**
 * Completeness of one source, as a verdict that can say complete only when
 * every condition for it holds: the source is current, both counts fresh and
 * not stamped ahead of now, a total the publisher states in the unit the
 * corpus stores, the publisher's latest read succeeded, no round figure from
 * a listing or a search, and as many held as published. Anything else with
 * both numbers is `unverified`, its ratio still shown with every reason.
 *
 * Two independent things can be unknown and they are kept apart: nobody has
 * asked the publisher what it holds, and nobody has counted what we hold.
 */
export type CaseLawSourceCompleteness =
  | ({ state: "complete" } & CaseLawCompletenessMeasurement)
  | ({
      state: "incomplete";
      /** Published decisions the corpus does not hold. */
      missing: number;
    } & CaseLawCompletenessMeasurement)
  | ({
      state: "unverified";
      reasons: [CaseLawCompletenessReason, ...CaseLawCompletenessReason[]];
    } & CaseLawCompletenessMeasurement)
  /**
   * No usable publisher total: none recorded, a total of zero, or a row the
   * adapter's declaration no longer stands behind. A failed read is still
   * stated, so a total that never arrives says since when.
   */
  | {
      state: "not-measured-yet";
      reasons: readonly PublishedCountUnreadableReason[];
    }
  /** A publisher total exists, but the corpus has never been counted. */
  | {
      state: "not-counted-yet";
      reasons: readonly PublishedCountUnreadableReason[];
    };

/** The one reason a source with nothing to compare can still carry. */
type PublishedCountUnreadableReason = Extract<
  CaseLawCompletenessReason,
  { type: typeof CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE }
>;

/** Whether the publisher's latest total read succeeded. */
export type CaseLawPublishedTotalRead =
  | { state: "read" }
  | { state: "unreadable"; since: Date }
  /** No read has been recorded since reads were recorded. */
  | { state: "not-recorded" };

/** The publisher-read outcome, from the source row's read columns. */
export const caseLawPublishedTotalReadOf = ({
  reportedTotalReadAt,
  reportedTotalUnreadableSince,
}: {
  reportedTotalReadAt: Date | null;
  reportedTotalUnreadableSince: Date | null;
}): CaseLawPublishedTotalRead => {
  if (reportedTotalUnreadableSince !== null) {
    return { state: "unreadable", since: reportedTotalUnreadableSince };
  }
  return reportedTotalReadAt === null
    ? { state: "not-recorded" }
    : { state: "read" };
};

type SourceCompletenessRead = {
  edition: AdapterEdition;
  /** The source's health; only a current source can be complete. */
  health: CaseLawSourceHealth;
  /** What the adapter declares its publisher's total counts, and how. */
  publisherTotal: PublisherTotalDeclaration;
  /** The persisted trio; all three are set together or all three are null. */
  reportedTotal: number | null;
  reportedTotalAsOf: Date | null;
  reportedTotalOrigin: SourceTotalOrigin | null;
  publishedTotalRead: CaseLawPublishedTotalRead;
  /** The persisted pair; both set together or both null. */
  storedTotal: number | null;
  storedTotalAsOf: Date | null;
  now: Date;
};

/**
 * Whether a stored instant is too old, or stamped too far ahead of `now`, to
 * state a count as today's.
 */
const countIsStale = (asOf: Date, now: Date) => {
  const ageMs = now.getTime() - asOf.getTime();
  return (
    ageMs > COVERAGE_COUNT_FRESH_WITHIN_MS || ageMs < -COVERAGE_CLOCK_SKEW_MS
  );
};

/**
 * Whether a count may be one a query capped: taken from our own listing or
 * from a search answer, never a holding the publisher states.
 */
const countMayBeCapped = (
  reportedBy: CaseLawTotalReporter,
  publisherTotal: PublisherTotalDeclaration,
) =>
  reportedBy === CASE_LAW_TOTAL_REPORTER.LISTING ||
  (reportedBy === CASE_LAW_TOTAL_REPORTER.PUBLISHER &&
    publisherTotal.type === "count" &&
    publisherTotal.basis === SOURCE_TOTAL_BASIS.PUBLISHER_STATED &&
    publisherTotal.statement.type === "search-results");

/** The basis of a total, as a reason when it is not the publisher's. */
const basisReasons = (
  reportedBy: CaseLawTotalReporter,
): CaseLawCompletenessReason[] => {
  switch (reportedBy) {
    case CASE_LAW_TOTAL_REPORTER.PUBLISHER:
      return [];
    case CASE_LAW_TOTAL_REPORTER.LISTING:
      return [{ type: CASE_LAW_COMPLETENESS_REASON.SELF_MEASURED }];
    case CASE_LAW_TOTAL_REPORTER.OPERATOR:
      return [{ type: CASE_LAW_COMPLETENESS_REASON.OPERATOR_STATED }];
    default:
      reportedBy satisfies never;
      return panic("Unhandled case-law total reporter");
  }
};

export const caseLawSourceCompleteness = ({
  edition,
  health,
  now,
  publishedTotalRead,
  reportedTotal,
  reportedTotalAsOf,
  reportedTotalOrigin,
  publisherTotal,
  storedTotal,
  storedTotalAsOf,
}: SourceCompletenessRead): CaseLawSourceCompleteness => {
  const unreadable: PublishedCountUnreadableReason[] =
    publishedTotalRead.state === "unreadable"
      ? [
          {
            type: CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE,
            since: publishedTotalRead.since.toISOString(),
          },
        ]
      : [];
  // A total of zero measures nothing, and a row an adapter's poll or census
  // wrote stops counting once the adapter declares no total; one recorded by
  // hand stands on its own.
  if (
    reportedTotal === null ||
    reportedTotalAsOf === null ||
    reportedTotalOrigin === null ||
    reportedTotal === 0 ||
    (publisherTotal.type === "none" &&
      reportedTotalOrigin !== SOURCE_TOTAL_ORIGIN.OPERATOR)
  ) {
    return { state: "not-measured-yet", reasons: unreadable };
  }
  if (storedTotal === null || storedTotalAsOf === null) {
    return { state: "not-counted-yet", reasons: unreadable };
  }
  // A count the adapter declares it takes from its own listing is never the
  // publisher's statement, whatever origin a row written before that
  // declaration still carries.
  const recordedBy = caseLawTotalReporterOf(reportedTotalOrigin);
  const reportedBy =
    recordedBy === CASE_LAW_TOTAL_REPORTER.PUBLISHER &&
    publisherTotal.type === "count" &&
    publisherTotal.basis === SOURCE_TOTAL_BASIS.OWN_LISTING
      ? CASE_LAW_TOTAL_REPORTER.LISTING
      : recordedBy;
  const unitsDiffer =
    publisherTotal.type === "count" && publisherTotal.unit.type === "other";
  const measurement = {
    stored: storedTotal,
    storedAsOf: storedTotalAsOf.toISOString(),
    reported: reportedTotal,
    reportedAsOf: reportedTotalAsOf.toISOString(),
    reportedBy,
    publisherStatement:
      reportedBy === CASE_LAW_TOTAL_REPORTER.PUBLISHER &&
      publisherTotal.type === "count" &&
      publisherTotal.basis === SOURCE_TOTAL_BASIS.PUBLISHER_STATED
        ? publisherTotal.statement
        : null,
  } satisfies CaseLawCompletenessMeasurement;
  const reasons: CaseLawCompletenessReason[] = [
    ...basisReasons(reportedBy),
    ...(edition.type === "snapshot"
      ? [{ type: CASE_LAW_COMPLETENESS_REASON.SNAPSHOT_DENOMINATOR } as const]
      : []),
    ...(unitsDiffer
      ? [{ type: CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER } as const]
      : []),
    ...(countMayBeCapped(reportedBy, publisherTotal) &&
    reportedTotal % COVERAGE_ROUND_TOTAL_MULTIPLE === 0
      ? [{ type: CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT } as const]
      : []),
    ...(storedTotal > reportedTotal
      ? [{ type: CASE_LAW_COMPLETENESS_REASON.HELD_EXCEEDS_PUBLISHED } as const]
      : []),
    ...(countIsStale(storedTotalAsOf, now)
      ? [
          {
            type: CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE,
            asOf: measurement.storedAsOf,
          } as const,
        ]
      : []),
    ...(countIsStale(reportedTotalAsOf, now)
      ? [
          {
            type: CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_STALE,
            asOf: measurement.reportedAsOf,
          } as const,
        ]
      : []),
    ...unreadable,
    // A fixed release states its own reason above; anything else that is not
    // current has counts that say nothing about today.
    ...(health.state !== CASE_LAW_COVERAGE_HEALTH.CURRENT &&
    edition.type !== "snapshot"
      ? [{ type: CASE_LAW_COMPLETENESS_REASON.UPDATES_NOT_CURRENT } as const]
      : []),
  ];
  const [first, ...rest] = reasons;
  if (first !== undefined) {
    return { state: "unverified", reasons: [first, ...rest], ...measurement };
  }
  return storedTotal < reportedTotal
    ? {
        state: "incomplete",
        missing: reportedTotal - storedTotal,
        ...measurement,
      }
    : { state: "complete", ...measurement };
};

/**
 * A country's completeness, kept as counts per state rather than as one
 * percentage. It is complete only when every one of its sources is: a
 * source nobody has measured or counted makes the country unverified, never
 * silently complete.
 */
export type CaseLawCountryCompleteness = {
  state: "complete" | "incomplete" | "unverified" | "not-measured-yet";
  /** Sources whose totals are summed below: every source with both numbers. */
  measuredSources: number;
  /** Sum of `stored` over those sources. */
  stored: number;
  /** Sum of `reported` over those sources. */
  reported: number;
  /**
   * The OLDEST count among the summed sources, never the newest: a sum is
   * only as current as its stalest part. Null when nothing was summed.
   */
  storedAsOf: string | null;
  completeSources: number;
  incompleteSources: number;
  unverifiedSources: number;
  /** Sources no publisher total has ever been recorded for. */
  notMeasuredSources: number;
  /** Sources with a publisher total whose corpus has never been counted. */
  notCountedSources: number;
};

const countryCompletenessState = (
  totals: Omit<CaseLawCountryCompleteness, "state">,
): CaseLawCountryCompleteness["state"] => {
  if (totals.measuredSources === 0) {
    return "not-measured-yet";
  }
  if (
    totals.unverifiedSources > 0 ||
    totals.notMeasuredSources > 0 ||
    totals.notCountedSources > 0
  ) {
    return "unverified";
  }
  return totals.incompleteSources > 0 ? "incomplete" : "complete";
};

export const caseLawCountryCompleteness = (
  sources: readonly CaseLawSourceCompleteness[],
): CaseLawCountryCompleteness => {
  const totals: Omit<CaseLawCountryCompleteness, "state"> = {
    measuredSources: 0,
    stored: 0,
    reported: 0,
    storedAsOf: null,
    completeSources: 0,
    incompleteSources: 0,
    unverifiedSources: 0,
    notMeasuredSources: 0,
    notCountedSources: 0,
  };

  for (const source of sources) {
    switch (source.state) {
      case "complete":
      case "incomplete":
      case "unverified": {
        totals.measuredSources += 1;
        totals.stored += source.stored;
        totals.reported += source.reported;
        // ISO 8601 UTC instants compare correctly as strings.
        if (
          totals.storedAsOf === null ||
          source.storedAsOf < totals.storedAsOf
        ) {
          totals.storedAsOf = source.storedAsOf;
        }
        if (source.state === "complete") {
          totals.completeSources += 1;
        } else if (source.state === "incomplete") {
          totals.incompleteSources += 1;
        } else {
          totals.unverifiedSources += 1;
        }
        break;
      }
      case "not-measured-yet": {
        totals.notMeasuredSources += 1;
        break;
      }
      case "not-counted-yet": {
        totals.notCountedSources += 1;
        break;
      }
      default: {
        source satisfies never;
        return panic("Unhandled case-law source completeness state");
      }
    }
  }

  return { state: countryCompletenessState(totals), ...totals };
};
