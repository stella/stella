import { panic } from "better-result";
import * as v from "valibot";

import {
  CASE_LAW_JURISDICTIONS,
  isCaseLawJurisdiction,
} from "./case-law-jurisdictions";
import type { CaseLawJurisdiction } from "./case-law-jurisdictions";
import { PUBLIC_CASE_LAW_COUNTRIES } from "./case-law-launch-readiness";

export type ProvisionLinkCapability =
  | { type: "supported"; languages: readonly string[] }
  | {
      type: "notSupportedYet";
      reason:
        | "no_profile"
        | "no_multilingual_profile"
        | "language_not_supported"
        | "unknown_jurisdiction";
    };

export const PROVISION_LINK_CAPABILITIES = {
  AUT: { type: "notSupportedYet", reason: "no_profile" },
  BRA: { type: "notSupportedYet", reason: "no_profile" },
  // parser-output-unchanged: [at-findok] The Spanish entry leaves Austrian provision linking unchanged.
  ESP: { type: "notSupportedYet", reason: "no_profile" },
  COE: { type: "notSupportedYet", reason: "no_profile" },
  CZE: { type: "supported", languages: ["cs"] },
  EU: { type: "notSupportedYet", reason: "no_multilingual_profile" },
  GBR: { type: "notSupportedYet", reason: "no_profile" },
  HUN: { type: "notSupportedYet", reason: "no_profile" },
  // parser-output-unchanged: [at-findok] The fiscal parser reads only AUT.reason, which the Italian entry leaves unchanged.
  ITA: { type: "notSupportedYet", reason: "no_profile" },
  POL: { type: "notSupportedYet", reason: "no_profile" },
  SVK: { type: "supported", languages: ["sk"] },
  USA: { type: "notSupportedYet", reason: "no_profile" },
} as const satisfies Record<CaseLawJurisdiction, ProvisionLinkCapability>;

export const provisionLinkCapability = (
  country: string,
  language: string,
): ProvisionLinkCapability => {
  if (!isCaseLawJurisdiction(country)) {
    return { type: "notSupportedYet", reason: "unknown_jurisdiction" };
  }
  const capability = PROVISION_LINK_CAPABILITIES[country];
  if (capability.type === "notSupportedYet") {
    return capability;
  }
  if (!capability.languages.some((supported) => supported === language)) {
    return { type: "notSupportedYet", reason: "language_not_supported" };
  }
  return capability;
};

/**
 * How far the decisions that could cite a statute are read for the provisions
 * they cite: of every citing country, of some, or of none. Only `tracked`
 * supports reading an empty list, or a count of zero, as no citation.
 */
export const PROVISION_LINK_TRACKINGS = [
  "tracked",
  "partly_tracked",
  "not_tracked",
] as const;
export type ProvisionLinkTracking = (typeof PROVISION_LINK_TRACKINGS)[number];

/** The countries whose decisions are read for the provisions they cite. */
export const PROVISION_LINK_COUNTRIES = CASE_LAW_JURISDICTIONS.filter(
  (country) => PROVISION_LINK_CAPABILITIES[country].type === "supported",
);

export const provisionLinkTracking = (
  citingCountries: readonly string[],
): ProvisionLinkTracking => {
  const read = citingCountries.filter((country) =>
    PROVISION_LINK_COUNTRIES.some((linked) => linked === country),
  ).length;
  if (read === 0) {
    return "not_tracked";
  }
  return read === citingCountries.length ? "tracked" : "partly_tracked";
};

/**
 * How far the decisions that may cite an act of `jurisdiction` are read: the
 * Union's acts are cited from every public country, a national act from its
 * own.
 */
export const statuteCitationTracking = (
  jurisdiction: string,
): ProvisionLinkTracking =>
  provisionLinkTracking(
    jurisdiction === "EU" ? PUBLIC_CASE_LAW_COUNTRIES : [jurisdiction],
  );

/** The jurisdictions whose acts carry a count of the decisions citing them. */
export const STATUTE_CITATION_COUNTED_JURISDICTIONS =
  CASE_LAW_JURISDICTIONS.filter(
    (jurisdiction) => statuteCitationTracking(jurisdiction) !== "not_tracked",
  );

/**
 * How many decisions cite an act, typed by what supports the number: a count
 * of the decisions read (`tracked` where every citing country is read), a
 * count not built yet, or none because no citing country is read.
 */
export const statuteCitedBySchema = v.variant("status", [
  v.object({
    status: v.literal("counted"),
    count: v.number(),
    tracking: v.picklist(["tracked", "partly_tracked"]),
  }),
  v.object({ status: v.literal("counting") }),
  v.object({ status: v.literal("not_tracked") }),
]);
export type StatuteCitedBy = v.InferOutput<typeof statuteCitedBySchema>;

/**
 * The number a reader may be shown: a count above zero is a floor however far
 * the citing decisions are read, a zero is a count of none only where every
 * one is read.
 */
export const shownStatuteCitationCount = (
  citedBy: StatuteCitedBy,
): number | null =>
  citedBy.status === "counted" &&
  (citedBy.count > 0 || citedBy.tracking === "tracked")
    ? citedBy.count
    : null;

/** `count` is null while the counts are still being built. */
export const statuteCitedBy = (
  jurisdiction: string,
  count: number | null,
): StatuteCitedBy => {
  const tracking = statuteCitationTracking(jurisdiction);
  switch (tracking) {
    case "not_tracked":
      return { status: "not_tracked" };
    case "tracked":
    case "partly_tracked":
      return count === null
        ? { status: "counting" }
        : { status: "counted", count, tracking };
    default: {
      tracking satisfies never;
      return panic(`Unhandled citation tracking: ${String(tracking)}`);
    }
  }
};

export type ProvisionPendingCount =
  | {
      type: "available";
      pendingCount: string;
      oldestPendingAt: string | null;
      sampledAt: string;
      revision: number;
      scopeGeneration: number;
    }
  | Extract<ProvisionLinkCapability, { type: "notSupportedYet" }>
  | {
      type: "unavailable";
      reason:
        | "state_not_seeded"
        | "scope_inactive"
        | "revision_unavailable"
        | "read_failed";
      lastSampledAt: string | null;
    };
