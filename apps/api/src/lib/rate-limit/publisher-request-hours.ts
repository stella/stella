import type { PublisherRequestHours } from "@stll/case-law-ingestion-core/publisher-gates";
import { createHolidayCalendar } from "@stll/deadlines";
import { Temporal } from "@stll/time";

export type PublisherHoursState =
  | { status: "open"; closesAt: Temporal.Instant }
  | { status: "closed"; opensAt: Temporal.Instant };

const SATURDAY = 6;
const holidayCalendar = createHolidayCalendar();

/**
 * Whether the gate is open all day. A date the calendar does not cover counts
 * as a working day, so an unknown holiday never opens a window.
 */
const isOpenAllDay = (
  { holidayJurisdiction }: PublisherRequestHours,
  date: Temporal.PlainDate,
): boolean =>
  date.dayOfWeek >= SATURDAY ||
  holidayCalendar
    .getPublicHoliday({ jurisdiction: holidayJurisdiction, date })
    .unwrapOr(null) !== null;

const atHour = (
  { timeZone }: PublisherRequestHours,
  date: Temporal.PlainDate,
  hour: number,
): Temporal.Instant =>
  date
    .toZonedDateTime({ timeZone, plainTime: new Temporal.PlainTime(hour) })
    .toInstant();

/**
 * The gate's window at one instant, read on the publisher's wall clock,
 * so a daylight-saving change moves the window with it.
 */
export const publisherHoursAt = (
  hours: PublisherRequestHours,
  instant: Temporal.Instant,
): PublisherHoursState => {
  const local = instant.toZonedDateTimeISO(hours.timeZone);
  const today = local.toPlainDate();
  if (!isOpenAllDay(hours, today)) {
    if (local.hour < hours.closesAtHour) {
      return {
        status: "open",
        closesAt: atHour(hours, today, hours.closesAtHour),
      };
    }
    if (local.hour < hours.opensAtHour) {
      return {
        status: "closed",
        opensAt: atHour(hours, today, hours.opensAtHour),
      };
    }
  }
  // Open through midnight: the window ends on the next working morning.
  let closingDay = today.add({ days: 1 });
  while (isOpenAllDay(hours, closingDay)) {
    closingDay = closingDay.add({ days: 1 });
  }
  return {
    status: "open",
    closesAt: atHour(hours, closingDay, hours.closesAtHour),
  };
};

/**
 * When a request that may take `durationMs` can leave: now, or the opening of
 * the next window when it would not finish within this one.
 */
export const publisherOpensAt = (
  hours: PublisherRequestHours,
  instant: Temporal.Instant,
  durationMs: number,
): Temporal.Instant => {
  const state = publisherHoursAt(hours, instant);
  if (state.status === "closed") {
    return state.opensAt;
  }
  if (
    instant.epochMilliseconds + durationMs <=
    state.closesAt.epochMilliseconds
  ) {
    return instant;
  }
  const next = publisherHoursAt(hours, state.closesAt);
  return next.status === "closed" ? next.opensAt : instant;
};
