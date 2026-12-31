import { panic } from "better-result";

import { lateStoredCount } from "@stll/api-contract/case-law-coverage";
import type { PublisherTotalStatement } from "@stll/case-law-ingestion-core/adapter-manifest";

import type {
  CaseLawCompletenessReason,
  CaseLawIngestionRun,
  CaseLawSourceCompleteness,
  CaseLawSourceHealth,
} from "@/api/handlers/case-law/decisions/coverage-health";
import {
  CASE_LAW_COMPLETENESS_REASON,
  CASE_LAW_COVERAGE_HEALTH,
} from "@/api/lib/case-law/coverage-verdict-contract";

/**
 * The English sentence for each coverage state and reason, for readers that
 * take text rather than a rendered page (the agent tool). The same words as
 * the page's English strings; every answer carries the typed value beside
 * its sentence, so nothing here is the only statement of a fact.
 */

/** The calendar day of an ISO 8601 instant, as the sentences print it. */
const dayOf = (instant: string) => instant.slice(0, 10);

export const caseLawIngestionRunSentence = (
  run: CaseLawIngestionRun,
): string | null => {
  switch (run.state) {
    case "running":
      return null;
    case "not-running":
      return run.lastEventAt === null
        ? "Scheduled updates are not running."
        : `Scheduled updates have not run since ${dayOf(run.lastEventAt)}.`;
    default:
      run satisfies never;
      return panic("Unhandled case-law ingestion run state");
  }
};

const sourceSyncSentence = (health: CaseLawSourceHealth): string => {
  switch (health.state) {
    case CASE_LAW_COVERAGE_HEALTH.CURRENT:
      return "Checked recently";
    case CASE_LAW_COVERAGE_HEALTH.DELAYED:
      return "Delayed";
    case CASE_LAW_COVERAGE_HEALTH.STALLED:
      return "Not updating";
    case CASE_LAW_COVERAGE_HEALTH.DISABLED:
      return "Switched off";
    case CASE_LAW_COVERAGE_HEALTH.SNAPSHOT:
      return "Fixed snapshot";
    case CASE_LAW_COVERAGE_HEALTH.ON_REQUEST: {
      const sentences = ["Checked on request"];
      if (health.lastSyncAt !== null) {
        sentences.push(`Last sync ${dayOf(health.lastSyncAt)}`);
      }
      if (health.failure !== null) {
        sentences.push(`Updates failing since ${dayOf(health.failure.since)}`);
      }
      return sentences.join(". ");
    }
    case CASE_LAW_COVERAGE_HEALTH.UNKNOWN:
      return "Update time unknown";
    case CASE_LAW_COVERAGE_HEALTH.FAILING:
      return `Updates failing since ${dayOf(health.since)}`;
    case CASE_LAW_COVERAGE_HEALTH.NOT_RUN:
      return health.lastAttemptAt === null
        ? "Not run yet"
        : `Not run since ${dayOf(health.lastAttemptAt)}`;
    default:
      health satisfies never;
      return panic("Unhandled case-law source health");
  }
};

export const caseLawSourceHealthSentence = (source: {
  health: CaseLawSourceHealth;
  completeness: CaseLawSourceCompleteness;
  storedAsOf?: string | null | undefined;
}): string => {
  const sync = sourceSyncSentence(source.health);
  const late = lateStoredCount(source);
  if (
    late === null ||
    ("reasons" in source.completeness &&
      source.completeness.reasons.some(
        ({ type }) => type === CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE,
      ))
  ) {
    return sync;
  }
  return late.asOf === null
    ? `${sync}. The stored count is out of date. Its date is unknown.`
    : `${sync}. The stored count from ${dayOf(late.asOf)} is out of date.`;
};

export const caseLawCompletenessReasonSentence = (
  reason: CaseLawCompletenessReason,
): string => {
  switch (reason.type) {
    case CASE_LAW_COMPLETENESS_REASON.SELF_MEASURED:
      return "Total counted from the publisher's listing";
    case CASE_LAW_COMPLETENESS_REASON.SNAPSHOT_DENOMINATOR:
      return "Total from a fixed release";
    case CASE_LAW_COMPLETENESS_REASON.OPERATOR_STATED:
      return "Total recorded by hand";
    case CASE_LAW_COMPLETENESS_REASON.WINDOW_SUSPECT:
      return "The total is a round figure and may be capped";
    case CASE_LAW_COMPLETENESS_REASON.HELD_EXCEEDS_PUBLISHED:
      return "More decisions held than the publisher lists";
    case CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER:
      return "The publisher counts in a different unit";
    case CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE:
      return `The stored count from ${dayOf(reason.asOf)} is out of date.`;
    case CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_STALE:
      return `The publisher's total dates from ${dayOf(reason.asOf)}`;
    case CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_READ_NOT_RECORDED:
      return "No successful read of the publisher's total has been recorded";
    case CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE:
      return `The publisher's total has not been readable since ${dayOf(reason.since)}`;
    case CASE_LAW_COMPLETENESS_REASON.NOT_RECONCILED:
      return "Decisions not compared one by one with the publisher's listing";
    case CASE_LAW_COMPLETENESS_REASON.UPDATES_NOT_CURRENT:
      return "We can’t confirm that the source is up to date";
    default:
      reason satisfies never;
      return panic("Unhandled case-law completeness reason");
  }
};

export const caseLawSourceCompletenessSentence = (
  completeness: CaseLawSourceCompleteness,
): string => {
  switch (completeness.state) {
    case "complete":
      return `Our count from ${dayOf(completeness.storedAsOf)} matches the publisher's total from ${dayOf(completeness.reportedAsOf)}`;
    case "incomplete":
      return completeness.missing === 1
        ? "1 decision missing"
        : `${completeness.missing} decisions missing`;
    case "unverified":
      return "Not verified";
    case "not-measured-yet":
      return "Not measured yet";
    case "not-counted-yet":
      return "Not counted yet";
    default:
      completeness satisfies never;
      return panic("Unhandled case-law source completeness state");
  }
};

/**
 * How the publisher states its total, where it is more than a holding it
 * states; null for a stated holding or a total the publisher did not state.
 */
export const caseLawPublisherStatementSentence = (
  statement: PublisherTotalStatement | null,
): string | null => {
  if (statement === null) {
    return null;
  }
  switch (statement.type) {
    case "stated-total":
      return null;
    case "search-results":
      return "The total is the hit count of the publisher's search";
    case "derived":
      return statement.arithmetic === "sum"
        ? "The total is our sum of counts the publisher states"
        : "The total is our difference of counts the publisher states";
    default:
      statement satisfies never;
      return panic("Unhandled publisher total statement");
  }
};
