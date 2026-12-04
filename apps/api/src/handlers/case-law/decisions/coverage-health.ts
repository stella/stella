import { panic } from "better-result";

import type {
  AdapterEdition,
  PublisherTotalDeclaration,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { SOURCE_TOTAL_BASIS } from "@stll/case-law-ingestion-core/ingestion-types";
import { compareCodeUnit } from "@stll/collation";
import { DAY_IN_MS } from "@stll/time";

import { SOURCE_TOTAL_ORIGIN } from "@/api/db/schema";
import type { SourceTotalOrigin } from "@/api/db/schema";
import {
  type AdapterFailureRun,
  adapterParkOf,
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
  /** The source has never recorded a sync, so there is nothing to judge. */
  UNKNOWN: "unknown",
  /** The source's latest attempts are a run of identical failures. */
  FAILING: "failing",
  /**
   * The run of failures is long enough that the source now asks the
   * publisher once a day ({@link adapterParkOf}).
   */
  PARKED: "parked",
} as const;

type CaseLawCoverageHealth =
  (typeof CASE_LAW_COVERAGE_HEALTH)[keyof typeof CASE_LAW_COVERAGE_HEALTH];

/** A country's headline: a failing source is weighed by its last sync. */
export type CaseLawCountryHealth = Exclude<
  CaseLawCoverageHealth,
  | typeof CASE_LAW_COVERAGE_HEALTH.FAILING
  | typeof CASE_LAW_COVERAGE_HEALTH.PARKED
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
      /** When the run of identical failures began. ISO 8601. */
      since: string;
      sameFailureCycles: number;
      /** The last successful sync, ISO 8601; null when there was none. */
      lastSyncAt: string | null;
    }
  | {
      state: typeof CASE_LAW_COVERAGE_HEALTH.PARKED;
      /** When the run of identical failures began. ISO 8601. */
      since: string;
      /** When the source next asks the publisher. ISO 8601. */
      nextAttemptAt: string;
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
 * How recently a publisher's own total must have been observed for the
 * completeness computed from it to be presented as current. Past this the
 * ratio is still shown, labelled `stale`: an old denominator is a fact worth
 * stating, not a number to quietly present as today's.
 */
export const COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS = 30 * DAY_IN_MS;

type SourceHealthRead = {
  /** `case_law_sources.enabled`. */
  enabled: boolean;
  /** What the adapter's manifest declares it reads. */
  edition: AdapterEdition;
  /** `case_law_sources.last_sync_at`; null before the first run. */
  lastSyncAt: Date | null;
  /**
   * The run of identical failures the source's latest attempt ends, from
   * its ingestion events; null when its latest attempt did not fail.
   */
  failureRun: AdapterFailureRun | null;
  /** The instant the windows are measured back from. */
  now: Date;
};

/** How long ago a sync was, as the timed states read it. */
const syncedState = (lastSyncAt: Date, now: Date) => {
  // A sync stamped ahead of `now` (clock skew between the ingestion host and
  // this one) is negative here and reads as current, which is the honest
  // answer: the source has just run.
  const elapsedMs = now.getTime() - lastSyncAt.getTime();
  if (elapsedMs <= COVERAGE_CURRENT_WITHIN_MS) {
    return CASE_LAW_COVERAGE_HEALTH.CURRENT;
  }
  if (elapsedMs <= COVERAGE_DELAYED_WITHIN_MS) {
    return CASE_LAW_COVERAGE_HEALTH.DELAYED;
  }
  return CASE_LAW_COVERAGE_HEALTH.STALLED;
};

/**
 * A source's health. The latest attempt is read apart from the last
 * success: a source whose latest attempts fail is never "current" on the
 * strength of a sync that came before them.
 */
export const caseLawSourceHealth = ({
  edition,
  enabled,
  failureRun,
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
  if (failureRun !== null) {
    const park = adapterParkOf(failureRun, now.getTime());
    return park === null
      ? {
          state: CASE_LAW_COVERAGE_HEALTH.FAILING,
          since: new Date(failureRun.startedAtMs).toISOString(),
          sameFailureCycles: failureRun.cycles,
          lastSyncAt: lastSync,
        }
      : {
          state: CASE_LAW_COVERAGE_HEALTH.PARKED,
          since: new Date(park.failingSinceMs).toISOString(),
          nextAttemptAt: new Date(park.untilMs).toISOString(),
          lastSyncAt: lastSync,
        };
  }
  if (lastSyncAt === null) {
    return { state: CASE_LAW_COVERAGE_HEALTH.UNKNOWN };
  }
  return {
    state: syncedState(lastSyncAt, now),
    lastSyncAt: lastSyncAt.toISOString(),
  };
};

/**
 * How long ingestion may record nothing at all, for any source, before the
 * page says it is not running. Every running worker records an event per
 * source each day, a parked source's daily attempt included.
 */
export const COVERAGE_INGESTION_SILENT_AFTER_MS = 2 * DAY_IN_MS;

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
  lastEventAt !== null &&
  now.getTime() - lastEventAt.getTime() <= COVERAGE_INGESTION_SILENT_AFTER_MS
    ? { state: "running" }
    : {
        state: "not-running",
        lastEventAt: lastEventAt?.toISOString() ?? null,
      };

/**
 * The share of a country's decisions that may sit in sources past `current`
 * while the country still reads as current.
 *
 * A searcher relies on the corpus as a whole, so a small source that lags
 * (a collection of older decisions, a regulator with a few hundred rulings)
 * is disclosed beside the headline rather than allowed to become it. A tenth
 * is the line past which a reader would plausibly miss something: below it
 * a lagging source changes few result lists.
 */
const COUNTRY_BEHIND_TOLERANCE = { numerator: 1, denominator: 10 } as const;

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
 * How a source weighs in its country's headline: by its last sync, and
 * never as current while its latest attempts fail. Null for a source no
 * sync judges.
 */
const countryWeighing = (
  health: CaseLawSourceHealth,
  now: Date,
): { lastSyncAt: string; state: CaseLawCountryHealth } | null => {
  switch (health.state) {
    case CASE_LAW_COVERAGE_HEALTH.CURRENT:
    case CASE_LAW_COVERAGE_HEALTH.DELAYED:
    case CASE_LAW_COVERAGE_HEALTH.STALLED:
      return { lastSyncAt: health.lastSyncAt, state: health.state };
    case CASE_LAW_COVERAGE_HEALTH.FAILING:
    case CASE_LAW_COVERAGE_HEALTH.PARKED: {
      if (health.lastSyncAt === null) {
        return null;
      }
      const synced = syncedState(new Date(health.lastSyncAt), now);
      return {
        lastSyncAt: health.lastSyncAt,
        state:
          synced === CASE_LAW_COVERAGE_HEALTH.STALLED
            ? CASE_LAW_COVERAGE_HEALTH.STALLED
            : CASE_LAW_COVERAGE_HEALTH.DELAYED,
      };
    }
    case CASE_LAW_COVERAGE_HEALTH.DISABLED:
    case CASE_LAW_COVERAGE_HEALTH.SNAPSHOT:
    case CASE_LAW_COVERAGE_HEALTH.UNKNOWN:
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
   * When the sources holding at least nine tenths of the country's decisions
   * had all synced, ISO 8601; null when no source is judged by its sync.
   * Chosen so the time and the state never disagree: the country is current
   * exactly when this instant is within the current window, and stalled
   * only when it is past the delayed one.
   */
  syncedAt: string | null;
};

const exceeds = (
  part: number,
  whole: number,
  share: { numerator: number; denominator: number },
) => part * share.denominator > whole * share.numerator;

/**
 * A country none of whose running sources has synced. A fixed release is no
 * fault, so it outranks a source that has never run; a country whose every
 * source is switched off is `disabled`, and one with no sources `unknown`.
 */
const unsyncedCountryHealth = (
  sources: readonly CountrySourceRead[],
): CaseLawCountryHealth => {
  if (sources.length === 0) {
    return CASE_LAW_COVERAGE_HEALTH.UNKNOWN;
  }
  if (
    sources.every(
      ({ health }) => health.state === CASE_LAW_COVERAGE_HEALTH.DISABLED,
    )
  ) {
    return CASE_LAW_COVERAGE_HEALTH.DISABLED;
  }
  return sources.some(
    ({ health }) => health.state === CASE_LAW_COVERAGE_HEALTH.SNAPSHOT,
  )
    ? CASE_LAW_COVERAGE_HEALTH.SNAPSHOT
    : CASE_LAW_COVERAGE_HEALTH.UNKNOWN;
};

/**
 * One country's headline from its sources', weighted by the decisions each
 * holds.
 *
 * A worst-of rule let one minor feed turn a whole country red while every
 * main court was current. The headline instead describes what a searcher
 * mostly relies on:
 *
 * - stalled when sources holding more than half the decisions are stalled;
 * - otherwise delayed when sources holding more than a tenth of them are
 *   behind (delayed or stalled);
 * - otherwise current. A lagging minor source stays visible source by source.
 *
 * Only sources judged by a sync take part. A source switched off, a fixed
 * release and a source that has never run keep the meaning they had: the
 * country reads `snapshot` or `unknown` only when no running source has
 * synced, `disabled` only when every source is switched off, and `unknown`
 * when it has no sources at all. When every judged source holds nothing yet
 * (a corpus still being loaded), each counts once, so a country is never
 * judged on an empty weight.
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
    return { health: unsyncedCountryHealth(sources), syncedAt: null };
  }

  const unweighted = judged.every(
    ({ publishedDecisions }) => publishedDecisions === 0,
  );
  const weightOf = ({ publishedDecisions }: { publishedDecisions: number }) =>
    unweighted ? 1 : publishedDecisions;
  let total = 0;
  let behind = 0;
  let stalled = 0;
  for (const source of judged) {
    const weight = weightOf(source);
    total += weight;
    if (source.health !== CASE_LAW_COVERAGE_HEALTH.CURRENT) {
      behind += weight;
    }
    if (source.health === CASE_LAW_COVERAGE_HEALTH.STALLED) {
      stalled += weight;
    }
  }

  // Newest first (ISO 8601 UTC instants compare correctly as strings): the
  // source at which the running weight first covers all but the tolerated
  // share is the instant the headline speaks for.
  const newestFirst = judged.toSorted(
    ({ lastSyncAt: left }, { lastSyncAt: right }) =>
      compareCodeUnit(right, left),
  );
  let covered = 0;
  const speaksFor =
    newestFirst.find((source) => {
      covered += weightOf(source);
      return !exceeds(total - covered, total, COUNTRY_BEHIND_TOLERANCE);
    }) ?? panic("The running weight always reaches the whole");

  if (exceeds(stalled, total, COUNTRY_STALLED_MAJORITY)) {
    return {
      health: CASE_LAW_COVERAGE_HEALTH.STALLED,
      syncedAt: speaksFor.lastSyncAt,
    };
  }
  return {
    health: exceeds(behind, total, COUNTRY_BEHIND_TOLERANCE)
      ? CASE_LAW_COVERAGE_HEALTH.DELAYED
      : CASE_LAW_COVERAGE_HEALTH.CURRENT,
    syncedAt: speaksFor.lastSyncAt,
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
 * How recently the corpus must have been counted for a completeness to be
 * stated from that count. The count is refreshed inside every ingestion
 * cycle, so three days without one means the refresh is not running.
 */
export const COVERAGE_STORED_TOTAL_FRESH_WITHIN_MS = 3 * DAY_IN_MS;

/**
 * A publisher total that is a whole multiple of this reads as a count the
 * publisher's own query may have capped (a page or window limit), never as
 * a holding; it is shown, but not trusted as the denominator.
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
} as const;

export type CaseLawCompletenessReason =
  | {
      type:
        | typeof CASE_LAW_COMPLETENESS_REASON.SELF_MEASURED
        | typeof CASE_LAW_COMPLETENESS_REASON.SNAPSHOT_DENOMINATOR
        | typeof CASE_LAW_COMPLETENESS_REASON.OPERATOR_STATED
        | typeof CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT
        | typeof CASE_LAW_COMPLETENESS_REASON.HELD_EXCEEDS_PUBLISHED
        | typeof CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER;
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
};

/**
 * Completeness of one source, as a verdict that can say complete only when
 * every condition for it holds: both counts fresh, a total the publisher
 * states in the unit the corpus stores, the publisher's latest read
 * succeeded, no round figure, and as many held as published. Anything else
 * with both numbers is `unverified`, its ratio still shown with every reason.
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
   * No publisher total has ever been recorded for this source. A failed
   * read is still stated, so a total that never arrives says since when.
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
  if (
    reportedTotal === null ||
    reportedTotalAsOf === null ||
    reportedTotalOrigin === null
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
  } satisfies CaseLawCompletenessMeasurement;
  const reasons: CaseLawCompletenessReason[] = [
    ...basisReasons(reportedBy),
    ...(edition.type === "snapshot"
      ? [{ type: CASE_LAW_COMPLETENESS_REASON.SNAPSHOT_DENOMINATOR } as const]
      : []),
    ...(unitsDiffer
      ? [{ type: CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER } as const]
      : []),
    ...(reportedTotal > 0 && reportedTotal % COVERAGE_ROUND_TOTAL_MULTIPLE === 0
      ? [{ type: CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT } as const]
      : []),
    ...(storedTotal > reportedTotal
      ? [{ type: CASE_LAW_COMPLETENESS_REASON.HELD_EXCEEDS_PUBLISHED } as const]
      : []),
    ...(now.getTime() - storedTotalAsOf.getTime() >
    COVERAGE_STORED_TOTAL_FRESH_WITHIN_MS
      ? [
          {
            type: CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE,
            asOf: measurement.storedAsOf,
          } as const,
        ]
      : []),
    ...(now.getTime() - reportedTotalAsOf.getTime() >
    COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS
      ? [
          {
            type: CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_STALE,
            asOf: measurement.reportedAsOf,
          } as const,
        ]
      : []),
    ...unreadable,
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
