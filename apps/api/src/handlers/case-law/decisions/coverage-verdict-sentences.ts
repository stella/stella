import { panic } from "better-result";

import {
  CASE_LAW_COMPLETENESS_REASON,
  CASE_LAW_COVERAGE_HEALTH,
  type CaseLawCompletenessReason,
  type CaseLawIngestionRun,
  type CaseLawSourceCompleteness,
  type CaseLawSourceHealth,
} from "@/api/handlers/case-law/decisions/coverage-health";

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
        ? "Updates are not running."
        : `Updates are not running. Figures date from ${dayOf(run.lastEventAt)}.`;
    default:
      run satisfies never;
      return panic("Unhandled case-law ingestion run state");
  }
};

export const caseLawSourceHealthSentence = (
  health: CaseLawSourceHealth,
): string => {
  switch (health.state) {
    case CASE_LAW_COVERAGE_HEALTH.CURRENT:
      return "Up to date";
    case CASE_LAW_COVERAGE_HEALTH.DELAYED:
      return "Delayed";
    case CASE_LAW_COVERAGE_HEALTH.STALLED:
      return "Not updating";
    case CASE_LAW_COVERAGE_HEALTH.DISABLED:
      return "Switched off";
    case CASE_LAW_COVERAGE_HEALTH.SNAPSHOT:
      return "Fixed snapshot";
    case CASE_LAW_COVERAGE_HEALTH.UNKNOWN:
      return "Not loaded yet";
    case CASE_LAW_COVERAGE_HEALTH.FAILING:
      return `Updates failing since ${dayOf(health.since)}`;
    case CASE_LAW_COVERAGE_HEALTH.PARKED:
      return `Paused, next attempt ${dayOf(health.nextAttemptAt)}`;
    default:
      health satisfies never;
      return panic("Unhandled case-law source health");
  }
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
      return "The publisher's total is a round figure and may be capped";
    case CASE_LAW_COMPLETENESS_REASON.HELD_EXCEEDS_PUBLISHED:
      return "More decisions held than the publisher lists";
    case CASE_LAW_COMPLETENESS_REASON.UNITS_DIFFER:
      return "The publisher counts in a different unit";
    case CASE_LAW_COMPLETENESS_REASON.HELD_COUNT_STALE:
      return `Our count dates from ${dayOf(reason.asOf)}`;
    case CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_STALE:
      return `The publisher's total dates from ${dayOf(reason.asOf)}`;
    case CASE_LAW_COMPLETENESS_REASON.PUBLISHED_COUNT_UNREADABLE:
      return `The publisher's total cannot be read since ${dayOf(reason.since)}`;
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
      return "Complete";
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
