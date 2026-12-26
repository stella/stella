import { Temporal } from "@stll/time";

export type Month = {
  /** Its first day, YYYY-MM-DD. */
  start: string;
  /** Its last day, YYYY-MM-DD. */
  end: string;
};

/** The calendar month that contains `date`. */
export const monthOf = (date: string): Month => {
  const start = Temporal.PlainDate.from(date).with({ day: 1 });
  return {
    start: start.toString(),
    end: start.add({ months: 1 }).subtract({ days: 1 }).toString(),
  };
};

/** The first day of the month `months` away from the one with `date`. */
export const shiftMonths = (date: string, months: number) =>
  Temporal.PlainDate.from(monthOf(date).start).add({ months }).toString();

export const isInMonth = (date: string, { start, end }: Month) =>
  start <= date && date <= end;

/** A month as the period controls name it. */
export const MONTH_AND_YEAR = {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
} as const satisfies Intl.DateTimeFormatOptions;
