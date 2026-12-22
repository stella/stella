/**
 * Match a provision link to its selected consolidation. Existing links infer
 * the wording from the decision date; that date does not establish which
 * wording the court applied.
 */

import {
  isEligibleLegislationExpression,
  LEGISLATION_EXPRESSION_KIND_APPLIES,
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
  const lastOpened = last?.versionValidFrom ?? "";
  // A version with no stated start sorts below every dated one, so it leaves
  // the date open only where no dated version had opened.
  const inconsistentSince = versions.some(
    ({ expressionKind, versionValidFrom, windowDisposition }) =>
      windowDisposition === "invalid-window" &&
      LEGISLATION_EXPRESSION_KIND_APPLIES[expressionKind] &&
      (versionValidFrom ?? "") >= lastOpened &&
      (versionValidFrom ?? "") <= date,
  );
  return inconsistentSince ? null : last;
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
