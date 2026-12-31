/**
 * Match a provision link to its selected consolidation. Existing links infer
 * the wording from the decision date; that date does not establish which
 * wording the court applied.
 */

import { panic } from "better-result";

import { parsePlainDate } from "@stll/time";

import {
  isEligibleLegislationExpression,
  LEGISLATION_EXPRESSION_KIND_APPLIES,
  legislationWindowEnd,
} from "./legislation-expression";
import type { LegislationExpressionEligibility } from "./legislation-expression";
import { provisionVersionAsOf } from "./provision-version-basis";

export type StatuteVersionWindow = LegislationExpressionEligibility & {
  /** Opens the window; null for a work kept as a single unversioned text. */
  versionValidFrom: string | null;
  /** Closes it, exclusive; null while the version is the one in force. */
  versionValidTo: string | null;
};

/**
 * The corpus half-open interval `[from, to)`: a version whose successor opens
 * on a date ends on that date. Dates are ISO date-only, which orders
 * correctly as text.
 *
 * Only an eligible version covers any date: one that never took effect, one
 * whose publisher dates are inconsistent, a withdrawn one or a promulgated
 * text keeps its stored dates as history, but a citation is never linked to
 * it as the wording in force.
 */
export const versionCoversDate = (
  version: StatuteVersionWindow,
  date: string,
): boolean =>
  isEligibleLegislationExpression(version) &&
  (version.versionValidFrom === null || version.versionValidFrom <= date) &&
  (version.versionValidTo === null || version.versionValidTo > date);

/** The consolidation in force on `date`, or null when the corpus holds none. */
export const pickVersionAt = <TVersion extends StatuteVersionWindow>(
  versions: readonly TVersion[],
  date: string,
): TVersion | null =>
  versions.find((version) => versionCoversDate(version, date)) ?? null;

/**
 * The consolidation a decision's citation opens: the one in force on `date`,
 * or the last one of a work that had ended by then. A court keeps applying a
 * repealed act to the facts it governed, and the resolve read answers such a
 * work the same way (`resolveWorksAtDate`), so a link follows it.
 *
 * Null when the dates leave the wording open: before the first consolidation,
 * in a stretch between two the corpus does not cover, or where a version
 * opened since the last one has an inconsistent publisher window.
 */
export const pickCitedVersion = <TVersion extends StatuteVersionWindow>(
  versions: readonly TVersion[],
  date: string,
): TVersion | null => {
  const inForce = pickVersionAt(versions, date);
  if (inForce !== null) {
    return inForce;
  }
  let last: TVersion | null = null;
  for (const version of versions) {
    if (!isEligibleLegislationExpression(version)) {
      continue;
    }
    if (version.versionValidFrom !== null && version.versionValidFrom > date) {
      return null;
    }
    if (
      last === null ||
      (version.versionValidFrom ?? "") > (last.versionValidFrom ?? "")
    ) {
      last = version;
    }
  }
  // Match `isInconsistentWindowGapAt` / `resolveWorksAtDate`: an
  // `invalid-window` version leaves the date unanswered only when it is the
  // latest non-withdrawn version of an applicable kind that opened by `date`.
  // A version with no stated start sorts below every dated one.
  let latestApplicableOpened = "";
  for (const {
    expressionKind,
    versionValidFrom,
    windowDisposition,
  } of versions) {
    if (
      !LEGISLATION_EXPRESSION_KIND_APPLIES[expressionKind] ||
      windowDisposition === "withdrawn"
    ) {
      continue;
    }
    const opened = versionValidFrom ?? "";
    if (opened <= date && opened > latestApplicableOpened) {
      latestApplicableOpened = opened;
    }
  }
  const inconsistentSince = versions.some(
    ({ expressionKind, versionValidFrom, windowDisposition }) =>
      windowDisposition === "invalid-window" &&
      LEGISLATION_EXPRESSION_KIND_APPLIES[expressionKind] &&
      (versionValidFrom ?? "") >= latestApplicableOpened &&
      (versionValidFrom ?? "") <= date,
  );
  return inconsistentSince ? null : last;
};

/** The last day a wording is read on, by the day the next one takes over. */
export const lastDayBefore = (end: string): string =>
  (parsePlainDate(end) ?? panic(`Stored window end ${end} is not a date`))
    .subtract({ days: 1 })
    .toString();

/**
 * The last day a version covers, by the first day outside it. An end on or
 * before the start leaves the version no day, so there is none to name: null,
 * never a day before the start.
 */
export const lastCoveredDay = ({
  versionValidFrom,
  on,
}: {
  versionValidFrom: string | null;
  on: string;
}): string | null =>
  versionValidFrom !== null && on <= versionValidFrom
    ? null
    : lastDayBefore(on);

/**
 * The day every label and notice closes an ended window on: its last covered
 * day, whatever the version's disposition. An empty or reversed window has
 * none. A version that cannot apply then keeps its stored end, which is what
 * its publisher stated; one that can apply names no day (null), because a
 * one-day window would be a reading nobody stated.
 */
export const closingDayOf = (
  version: LegislationExpressionEligibility & {
    versionValidFrom: string | null;
    on: string;
  },
): string | null =>
  lastCoveredDay(version) ??
  (isEligibleLegislationExpression(version) ? null : version.on);

/**
 * The day a consolidation's text is read for, when the reader asks about
 * `day`: that day while the version covers it, else the nearest day the
 * version does cover. An old version never reads as if a change after its own
 * end had taken effect, nor a coming one as if it had not begun. A version
 * that ended on no stated day is known to cover only the day it opened.
 */
export const wordingDayOf = (
  {
    versionValidFrom,
    ...window
  }: Pick<StatuteVersionWindow, "versionValidFrom"> &
    Omit<Parameters<typeof legislationWindowEnd>[0], "claimCutoff">,
  day: string,
): string => {
  if (versionValidFrom !== null && day < versionValidFrom) {
    return versionValidFrom;
  }
  // The reading day follows stored dates even beyond the claim.
  const end = legislationWindowEnd({ ...window, claimCutoff: null });
  if (end.type === "not-stated") {
    return versionValidFrom ?? day;
  }
  if (end.type === "open" || day < end.on) {
    return day;
  }
  return (
    lastCoveredDay({ versionValidFrom, on: end.on }) ?? versionValidFrom ?? day
  );
};

type ReferencesOutsideVersionOptions = {
  decisionAsOf: string | null;
  references: readonly Parameters<typeof provisionVersionAsOf>[0][];
};

/**
 * Whether a work's other consolidations have to be read: some reference
 * selects a version the resolved consolidation does not cover. A reference to
 * wording that consolidation still carries is answered by it alone, which is
 * why the versions read is not started for it.
 */
export const referencesOutsideVersion = (
  version: StatuteVersionWindow,
  { decisionAsOf, references }: ReferencesOutsideVersionOptions,
): boolean =>
  references.some((reference) => {
    const asOf = provisionVersionAsOf(reference, decisionAsOf);
    return asOf !== null && !versionCoversDate(version, asOf);
  });
