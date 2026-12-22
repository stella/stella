import { isPublicCountry } from "@stll/api-contract/public-country-capability";
import { legalDayTimeZone } from "@stll/api-contract/public-country-legal-day";
import { Temporal } from "@stll/time";

type Timing = { publishAt: string | null; lawCountry: string | null };

/** Midnight in the law's jurisdiction, independent of the reviewer and host. */
export const publicationInstant = ({
  publishAt,
  lawCountry,
}: Timing): Date | null => {
  if (
    publishAt === null ||
    lawCountry === null ||
    !isPublicCountry(lawCountry)
  ) {
    return null;
  }
  const day = Temporal.PlainDate.from(publishAt);
  return new Date(
    day.toZonedDateTime(legalDayTimeZone(lawCountry)).epochMilliseconds,
  );
};
export const publicationTiming = (proposal: Timing, now: Date) => {
  const at = publicationInstant(proposal);
  if (at === null) {
    return "undated";
  }
  return now.getTime() < at.getTime() ? "future" : "due";
};
