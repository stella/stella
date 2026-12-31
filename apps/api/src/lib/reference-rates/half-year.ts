import { Temporal } from "@stll/time";

/** The first day of the calendar half-year `date` falls in. */
export const halfYearStart = (date: Temporal.PlainDate): Temporal.PlainDate =>
  Temporal.PlainDate.from({
    year: date.year,
    month: date.month <= 6 ? 1 : 7,
    day: 1,
  });

/** The last day of the calendar half-year `date` falls in. */
export const halfYearEnd = (date: Temporal.PlainDate): Temporal.PlainDate =>
  halfYearStart(date).add({ months: 6 }).subtract({ days: 1 });
