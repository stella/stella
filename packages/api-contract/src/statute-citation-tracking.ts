import { panic } from "better-result";
import * as v from "valibot";

import { CASE_LAW_JURISDICTIONS } from "./case-law-jurisdictions";
import { PUBLIC_CASE_LAW_COUNTRIES } from "./case-law-launch-readiness";
import { PROVISION_LINK_CAPABILITIES } from "./provision-link-capability";

/** Parser support admits recorded links. A live read cannot certify their absence. */
export const PROVISION_LINK_TRACKINGS = [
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
): ProvisionLinkTracking =>
  citingCountries.some((country) =>
    PROVISION_LINK_COUNTRIES.some((linked) => linked === country),
  )
    ? "partly_tracked"
    : "not_tracked";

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

/** A built projection counts known links, including when none have been recorded yet. */
export const statuteCitedBySchema = v.variant("status", [
  v.object({
    status: v.literal("counted"),
    count: v.number(),
    tracking: v.literal("partly_tracked"),
  }),
  v.object({ status: v.literal("counting") }),
  v.object({ status: v.literal("not_tracked") }),
]);
export type StatuteCitedBy = v.InferOutput<typeof statuteCitedBySchema>;

/** Only a positive lower bound is informative to a reader. */
export const shownStatuteCitationCount = (
  citedBy: StatuteCitedBy,
): number | null =>
  citedBy.status === "counted" && citedBy.count > 0 ? citedBy.count : null;

/** `count` is null while the counts are still being built. */
export const statuteCitedBy = (
  jurisdiction: string,
  count: number | null,
): StatuteCitedBy => {
  const tracking = statuteCitationTracking(jurisdiction);
  switch (tracking) {
    case "not_tracked":
      return { status: "not_tracked" };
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
