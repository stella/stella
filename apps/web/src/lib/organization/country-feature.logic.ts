import type { CountryCode, PracticeJurisdiction } from "@/lib/jurisdictions";

/**
 * What is stored for a feature that belongs to certain countries: `unread`
 * is a read that failed, which never counts as "nothing stored".
 */
export type CountryFeatureRecords = "pending" | "none" | "some" | "unread";

type CountryFeatureOptions = {
  /** The countries whose practice the feature serves. */
  countries: readonly CountryCode[];
  /** The organization's saved countries, once they are read. */
  practice: readonly PracticeJurisdiction[] | undefined;
  records: CountryFeatureRecords;
};

/**
 * Whether a feature made for certain countries is offered: to an organization
 * that practises in one of them, and to one that already has records of it or
 * whose records could not be read, so stored records never drop out of sight.
 */
export const countryFeatureOffered = ({
  countries,
  practice,
  records,
}: CountryFeatureOptions): boolean =>
  records === "some" ||
  records === "unread" ||
  practice?.some(({ countryCode }) => countries.includes(countryCode)) === true;
