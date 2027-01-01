import {
  isEligibleLegislationExpression,
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";
import type {
  LegislationExpressionEligibility,
  LegislationInconsistentVersion,
  LegislationWindowDisposition,
} from "@stll/api-contract/legislation-expression";
import type { LegislationDocumentStatus } from "@stll/api-contract/legislation-status";

import { resolveStatuteTemporalStatus } from "@/features/statutes/statute-status";
import type { TranslationKey } from "@/i18n/types";

/**
 * What a version that can never apply is called in place of a period in
 * force. Its dates stay visible as the publisher stated them; the label is
 * what stops them reading as a time the text applied.
 */
const INELIGIBLE_EXPRESSION_LABEL_KEYS = {
  "never-in-force": "statutes.status.neverInForce",
  "invalid-window": "statutes.expression.invalidWindow",
  withdrawn: "statutes.expression.withdrawn",
  // An effective window that still cannot apply belongs to a promulgated
  // text, which sits beside the consolidations and never answers for them.
  effective: "statutes.expression.promulgated",
} as const satisfies Record<LegislationWindowDisposition, TranslationKey>;

type IneligibleExpressionLabelKey =
  (typeof INELIGIBLE_EXPRESSION_LABEL_KEYS)[LegislationWindowDisposition];

/**
 * The label a version carries instead of an in-force period, or null for a
 * version that can apply. The API decides eligibility by the same rule
 * (`isEligibleLegislationExpression`), so the reader never labels a version
 * the corpus answers with, nor presents one it never answers with as in
 * force.
 */
export const ineligibleExpressionLabelKey = (
  version: LegislationExpressionEligibility,
): IneligibleExpressionLabelKey | null =>
  isEligibleLegislationExpression(version)
    ? null
    : INELIGIBLE_EXPRESSION_LABEL_KEYS[version.windowDisposition];

type VersionStanding = LegislationExpressionEligibility & {
  /** The API's pick for the act's page, which may be a version not in force. */
  isDefault: boolean;
  status: LegislationDocumentStatus;
};

/**
 * Whether a version list marks this version as the one in force. The default
 * alone does not say so: an act with no version in force still has one, and a
 * publisher may state another status for it.
 */
export const isVersionInForce = (version: VersionStanding): boolean =>
  version.isDefault &&
  version.status === "current" &&
  isEligibleLegislationExpression(version);

/**
 * Whether a version is named by the day it takes effect: one that opens later
 * and can apply then. A version that cannot apply never takes effect.
 */
export const isComingVersion = (
  version: LegislationExpressionEligibility & {
    status: string;
    statusDay: string;
    versionValidFrom: string | null;
  },
): boolean =>
  isEligibleLegislationExpression(version) &&
  resolveStatuteTemporalStatus({
    status: version.status,
    statusDay: version.statusDay,
    validFrom: version.versionValidFrom,
  }) === "future";

/**
 * A date the publisher's own inconsistent dates leave without an in-force
 * reading, with the versions responsible as the publisher stated them.
 */
export type StatuteWindowGap = {
  windowGap: readonly LegislationInconsistentVersion[];
};

/** Whether a slug read answered with the publisher-data gap. */
export const isStatuteWindowGap = (value: unknown): value is StatuteWindowGap =>
  typeof value === "object" && value !== null && "windowGap" in value;

/**
 * The eligibility fields read off untyped data (a route's loader data), or
 * null when they are absent or not values the contract knows.
 */
export const readExpressionEligibility = (
  expressionKind: string | null,
  windowDisposition: string | null,
): LegislationExpressionEligibility | null => {
  const kind = LEGISLATION_EXPRESSION_KINDS.find(
    (known) => known === expressionKind,
  );
  const disposition = LEGISLATION_WINDOW_DISPOSITIONS.find(
    (known) => known === windowDisposition,
  );
  return kind === undefined || disposition === undefined
    ? null
    : { expressionKind: kind, windowDisposition: disposition };
};
