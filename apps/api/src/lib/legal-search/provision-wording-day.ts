import { panic } from "better-result";

import { isPublicCountry } from "@stll/api-contract/public-country-capability";
import { legalDayTimeZone } from "@stll/api-contract/public-country-legal-day";
import { todayFor } from "@stll/time";

/** The day a country's law reads as today, for a clock a test can set. */
export type LegalToday = (country: string) => string;

export const legalToday: LegalToday = (country) =>
  isPublicCountry(country)
    ? todayFor(legalDayTimeZone(country)).toString()
    : panic(`Country ${country} has no legal day`);
