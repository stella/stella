import type { PublicCountry } from "@stll/api-contract/public-country-capability";
import { legalDayTimeZone } from "@stll/api-contract/public-country-legal-day";
import { todayFor } from "@stll/time";

/**
 * The calendar date `days` from today in the country's legal-day zone, as the
 * statute date columns store it. Statute reads take today in that zone, so a
 * fixture dated from the UTC day is a day off around local midnight.
 */
export const legalDayFromToday = (
  country: PublicCountry,
  days: number,
): string => todayFor(legalDayTimeZone(country)).add({ days }).toString();
