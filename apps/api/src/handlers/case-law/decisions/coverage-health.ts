import { panic } from "better-result";

import type { AdapterEdition } from "@stll/case-law-ingestion-core/adapter-manifest";
import { compareCodeUnit } from "@stll/collation";
import { DAY_IN_MS } from "@stll/time";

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
} as const;

export type CaseLawCoverageHealth =
  (typeof CASE_LAW_COVERAGE_HEALTH)[keyof typeof CASE_LAW_COVERAGE_HEALTH];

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
  /** The instant the windows are measured back from. */
  now: Date;
};

export const caseLawSourceHealth = ({
  edition,
  enabled,
  lastSyncAt,
  now,
}: SourceHealthRead): CaseLawCoverageHealth => {
  if (!enabled) {
    return CASE_LAW_COVERAGE_HEALTH.DISABLED;
  }
  switch (edition.type) {
    case "snapshot":
      return CASE_LAW_COVERAGE_HEALTH.SNAPSHOT;
    case "live":
      break;
    default:
      edition satisfies never;
      return panic("Unhandled adapter edition");
  }
  if (lastSyncAt === null) {
    return CASE_LAW_COVERAGE_HEALTH.UNKNOWN;
  }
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

/** A health that is measured from a sync, so it carries one. */
const TIMED_HEALTH = new Set<CaseLawCoverageHealth>([
  CASE_LAW_COVERAGE_HEALTH.CURRENT,
  CASE_LAW_COVERAGE_HEALTH.DELAYED,
  CASE_LAW_COVERAGE_HEALTH.STALLED,
]);

type CountrySourceRead = {
  health: CaseLawCoverageHealth;
  /** The source's last sync, ISO 8601 UTC; set for every timed state. */
  lastSyncAt: string | null;
  /** Searchable decisions the source holds: its weight in the headline. */
  publishedDecisions: number;
};

/** One country's headline: its state and the instant that state speaks for. */
type CaseLawCountryFreshness = {
  health: CaseLawCoverageHealth;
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
): CaseLawCoverageHealth => {
  if (sources.length === 0) {
    return CASE_LAW_COVERAGE_HEALTH.UNKNOWN;
  }
  if (
    sources.every(({ health }) => health === CASE_LAW_COVERAGE_HEALTH.DISABLED)
  ) {
    return CASE_LAW_COVERAGE_HEALTH.DISABLED;
  }
  return sources.some(
    ({ health }) => health === CASE_LAW_COVERAGE_HEALTH.SNAPSHOT,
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
): CaseLawCountryFreshness => {
  const judged = sources.flatMap(
    ({ health, lastSyncAt, publishedDecisions }) =>
      TIMED_HEALTH.has(health)
        ? [
            {
              health,
              lastSyncAt:
                lastSyncAt ?? panic("A source judged by its sync has no sync"),
              publishedDecisions,
            },
          ]
        : [],
  );
  if (judged.length === 0) {
    return { health: unsyncedCountryHealth(sources), syncedAt: null };
  }

  const unweighted = judged.every(
    ({ publishedDecisions }) => publishedDecisions === 0,
  );
  const weightOf = ({ publishedDecisions }: CountrySourceRead) =>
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

export type CaseLawTotalReporter =
  (typeof CASE_LAW_TOTAL_REPORTER)[keyof typeof CASE_LAW_TOTAL_REPORTER];

/**
 * The numbers a completeness is computed from, and when each was observed.
 *
 * Both as-of instants travel with the pair because the two are observed
 * independently and can be far apart: the corpus is counted every few hours on
 * the ingestion side, the publisher's total whenever its count endpoint is
 * polled. A ratio whose halves were observed months apart is still worth
 * showing, but not without saying so.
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
 * Completeness of one source, as a total state.
 *
 * Two independent things can be unknown and they are kept apart: nobody has
 * asked the publisher what it holds, and nobody has counted what we hold. A
 * reader checking whether a corpus is being kept up needs to know which,
 * because they are different jobs to go and do.
 */
export type CaseLawSourceCompleteness =
  | ({ state: "measured" } & CaseLawCompletenessMeasurement)
  /** The publisher's total is older than the freshness window. */
  | ({ state: "stale" } & CaseLawCompletenessMeasurement)
  /** No publisher total has ever been recorded for this source. */
  | { state: "not-measured-yet" }
  /** A publisher total exists, but the corpus has never been counted. */
  | { state: "not-counted-yet" };

type SourceCompletenessRead = {
  /** The persisted trio; all three are set together or all three are null. */
  reportedTotal: number | null;
  reportedTotalAsOf: Date | null;
  reportedBy: CaseLawTotalReporter | null;
  /** The persisted pair; both set together or both null. */
  storedTotal: number | null;
  storedTotalAsOf: Date | null;
  now: Date;
};

export const caseLawSourceCompleteness = ({
  now,
  reportedBy,
  reportedTotal,
  reportedTotalAsOf,
  storedTotal,
  storedTotalAsOf,
}: SourceCompletenessRead): CaseLawSourceCompleteness => {
  if (
    reportedTotal === null ||
    reportedTotalAsOf === null ||
    reportedBy === null
  ) {
    return { state: "not-measured-yet" };
  }
  if (storedTotal === null || storedTotalAsOf === null) {
    return { state: "not-counted-yet" };
  }
  const measurement = {
    stored: storedTotal,
    storedAsOf: storedTotalAsOf.toISOString(),
    reported: reportedTotal,
    reportedAsOf: reportedTotalAsOf.toISOString(),
    reportedBy,
  } satisfies CaseLawCompletenessMeasurement;
  const observedMsAgo = now.getTime() - reportedTotalAsOf.getTime();
  return observedMsAgo <= COVERAGE_REPORTED_TOTAL_FRESH_WITHIN_MS
    ? { state: "measured", ...measurement }
    : { state: "stale", ...measurement };
};

/**
 * A country's completeness, kept as counts per state rather than as one
 * percentage.
 *
 * Only the sources that carry both numbers are summed; the rest are counted
 * beside the sum. Folding an unmeasured source into a ratio would make a
 * corpus nobody has checked look as complete as one that has been.
 */
export type CaseLawCountryCompleteness = {
  /** Sources whose totals are summed below. */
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
  /** Sources whose publisher total is older than the freshness window. */
  staleSources: number;
  /** Sources no publisher total has ever been recorded for. */
  notMeasuredSources: number;
  /** Sources with a publisher total whose corpus has never been counted. */
  notCountedSources: number;
};

export const caseLawCountryCompleteness = (
  sources: readonly CaseLawSourceCompleteness[],
): CaseLawCountryCompleteness => {
  const totals: CaseLawCountryCompleteness = {
    measuredSources: 0,
    stored: 0,
    reported: 0,
    storedAsOf: null,
    staleSources: 0,
    notMeasuredSources: 0,
    notCountedSources: 0,
  };

  for (const source of sources) {
    switch (source.state) {
      case "measured":
      case "stale": {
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
        if (source.state === "stale") {
          totals.staleSources += 1;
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

  return totals;
};
