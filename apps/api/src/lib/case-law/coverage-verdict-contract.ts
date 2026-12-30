import * as v from "valibot";

import { boundedString } from "@/api/lib/search/response-text-bounds";

/** Older web clients panic on an unfamiliar source state. The query also
 * separates the two representations in public HTTP caches. */
export const sourceHealthQuery = v.optional(v.literal("schedule"));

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
  /** There is no recorded successful read for this polled total. */
  PUBLISHED_COUNT_READ_NOT_RECORDED: "published-count-read-not-recorded",
  /** The latest attempts to read the publisher's total failed. */
  PUBLISHED_COUNT_UNREADABLE: "published-count-unreadable",
  /**
   * The two totals agree, but the publisher's listing has not been compared
   * slice by slice: equal totals can hold different decisions.
   */
  NOT_RECONCILED: "not-reconciled",
  /** The source is not current, so its counts say nothing about today. */
  UPDATES_NOT_CURRENT: "updates-not-current",
} as const;

/**
 * How current a source is, as named states, which `coverage-health.ts`
 * derives and nowhere else.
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
   * Ingestion as a whole runs, but nothing has asked this standing source for
   * `COVERAGE_INGESTION_SILENT_AFTER_MS`: it is not scheduled, which is a
   * different remedy from a source asked and failing. A source whose cycles
   * run on request never reads so.
   */
  NOT_RUN: "not-run",
  ON_REQUEST: "on-request",
} as const;

type CaseLawCoverageHealth =
  (typeof CASE_LAW_COVERAGE_HEALTH)[keyof typeof CASE_LAW_COVERAGE_HEALTH];

/**
 * A country's headline: a failing or unscheduled source is weighed by
 * its last sync.
 */
export type CaseLawCountryHealth = Exclude<
  CaseLawCoverageHealth,
  | typeof CASE_LAW_COVERAGE_HEALTH.FAILING
  | typeof CASE_LAW_COVERAGE_HEALTH.ON_REQUEST
  | typeof CASE_LAW_COVERAGE_HEALTH.NOT_RUN
>;

/** Every state a country's headline can take, for the schemas that list them. */
export const CASE_LAW_COUNTRY_HEALTHS: readonly CaseLawCountryHealth[] =
  Object.values(CASE_LAW_COVERAGE_HEALTH).filter(
    (health): health is CaseLawCountryHealth =>
      health !== CASE_LAW_COVERAGE_HEALTH.FAILING &&
      health !== CASE_LAW_COVERAGE_HEALTH.ON_REQUEST &&
      health !== CASE_LAW_COVERAGE_HEALTH.NOT_RUN,
  );

/** The API bounds timestamps in bytes. Agent projections use their own text codec. */
export const createCaseLawSourceHealthSchema = <
  TInstant extends v.GenericSchema<string, string>,
>(
  instant: TInstant,
) => {
  const storedCountHealth = v.optional(v.literal("stale"));
  return v.variant("state", [
    v.object({
      storedCount: storedCountHealth,
      state: v.literal(CASE_LAW_COVERAGE_HEALTH.ON_REQUEST),
      lastSyncAt: v.nullable(instant),
      failure: v.nullable(
        v.strictObject({ since: instant, failedAttempts: v.number() }),
      ),
    }),
    v.object({
      storedCount: storedCountHealth,
      state: v.picklist([
        CASE_LAW_COVERAGE_HEALTH.CURRENT,
        CASE_LAW_COVERAGE_HEALTH.DELAYED,
        CASE_LAW_COVERAGE_HEALTH.STALLED,
      ]),
      lastSyncAt: instant,
    }),
    v.object({
      storedCount: storedCountHealth,
      state: v.literal(CASE_LAW_COVERAGE_HEALTH.FAILING),
      since: instant,
      failedAttempts: v.number(),
      lastSyncAt: v.nullable(instant),
    }),
    v.object({
      storedCount: storedCountHealth,
      state: v.literal(CASE_LAW_COVERAGE_HEALTH.NOT_RUN),
      lastAttemptAt: v.nullable(instant),
      lastSyncAt: v.nullable(instant),
    }),
    v.object({
      storedCount: storedCountHealth,
      state: v.picklist([
        CASE_LAW_COVERAGE_HEALTH.DISABLED,
        CASE_LAW_COVERAGE_HEALTH.SNAPSHOT,
        CASE_LAW_COVERAGE_HEALTH.UNKNOWN,
      ]),
    }),
  ]);
};

export const caseLawSourceHealthSchema = createCaseLawSourceHealthSchema(
  boundedString(128),
);
