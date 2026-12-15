import { useFormatter } from "use-intl";

/**
 * How Activity writes a time of day. The window's language picks the 12- or
 * 24-hour clock; the day calendar's own labels take the same options from the
 * same locale, so a review row, a calendar block and the first-open preview
 * read alike. Nothing in Activity sets an hour cycle of its own
 * (`tests/activity-time-format.test.ts`).
 */
export const ACTIVITY_TIME_OPTIONS = {
  hour: "numeric",
  minute: "2-digit",
} as const satisfies Intl.DateTimeFormatOptions;

/** Activity's time of day and time range, in the window's language. */
export const useActivityTime = () => {
  const format = useFormatter();
  return {
    range: (startMs: number, endMs: number) =>
      format.dateTimeRange(startMs, endMs, ACTIVITY_TIME_OPTIONS),
    time: (ms: number) => format.dateTime(ms, ACTIVITY_TIME_OPTIONS),
  };
};
