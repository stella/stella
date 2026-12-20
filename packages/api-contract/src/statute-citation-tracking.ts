import { panic } from "better-result";
import * as v from "valibot";

import { CASE_LAW_JURISDICTIONS } from "./case-law-jurisdictions";
import { PUBLIC_CASE_LAW_COUNTRIES } from "./case-law-launch-readiness";
import { PROVISION_LINK_CAPABILITIES } from "./provision-link-capability";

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
