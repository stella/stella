import { todayFor } from "@stll/time";
import { useClockReading } from "@stll/ui/effects";

const DAY_CHECK_INTERVAL_MS = 60_000;

const DAY_READING = Symbol("DayReading");

/**
 * The calendar day in a time zone, read from the clock. A date copied from
 * elsewhere cannot stand in for it: only `useDayReading` mints one.
 */
export type DayReading = {
  readonly [DAY_READING]: true;
  /** `YYYY-MM-DD`. */
  readonly today: string;
};

/**
 * The day in the zone while the component is mounted; it moves on at midnight
 * there.
 */
export const useDayReading = (timeZone: string): DayReading => ({
  [DAY_READING]: true,
  today: useClockReading(DAY_CHECK_INTERVAL_MS, () =>
    todayFor(timeZone).toString(),
  ),
});
