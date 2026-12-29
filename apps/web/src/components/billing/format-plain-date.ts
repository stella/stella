import type { createFormatter } from "use-intl/core";

import { parsePlainDate } from "@stll/time";

// Billing dates (date worked, date incurred, invoice and due dates) are plain
// calendar dates. They are formatted as UTC midnight with `timeZone: "UTC"`,
// so the reader's own time zone never shifts the day.

/** A plain date (`YYYY-MM-DD`) as epoch milliseconds at UTC midnight. */
export const plainDateEpoch = (date: string) =>
  parsePlainDate(date)?.toZonedDateTime("UTC").epochMilliseconds ?? 0;

/** Keep the local date together inside a sentence, including the month name. */
export const inlinePlainDate = (
  format: ReturnType<typeof createFormatter>,
  date: string,
  dateStyle: "long" | "medium" = "long",
) =>
  format
    .dateTime(plainDateEpoch(date), { dateStyle, timeZone: "UTC" })
    .replaceAll(" ", "\u00a0");

const SHORT_DATE = {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
} as const satisfies Intl.DateTimeFormatOptions;

export const MEDIUM_DATE = {
  dateStyle: "medium",
  timeZone: "UTC",
} as const satisfies Intl.DateTimeFormatOptions;

/**
 * A plain date in a list: day and month, and the year where it is not this
 * one. `today` is the reader's day, YYYY-MM-DD.
 */
export const listDate = (date: string, today: string) =>
  date.slice(0, 4) === today.slice(0, 4) ? SHORT_DATE : MEDIUM_DATE;
