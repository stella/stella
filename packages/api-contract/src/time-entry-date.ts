import { panic } from "better-result";

import { parsePlainDate, Temporal } from "@stll/time";

/**
 * Which days time can be recorded on, as the API enforces it and as clients
 * explain it. Both sides build the limits from the organization's time policy
 * with `timeEntryDateLimits`, so a client never states a rule of its own.
 */
export type TimeEntryDateLimits = {
  /** Days back from today that stay open; null when there is no such limit. */
  editWindowDays: number | null;
  /** The last closed day, inclusive; null when no month is closed. */
  lockedThrough: string | null;
};

/** For a client that has not read the policy: it claims no limit. */
export const UNKNOWN_TIME_ENTRY_DATE_LIMITS: TimeEntryDateLimits = {
  editWindowDays: null,
  lockedThrough: null,
};

type TimeEntryDateLimitsOptions = {
  policy: {
    timeEditWindowDays: number;
    timeLockedThroughMonth: string | null;
  };
  /** Approvers may work outside the edit window, never in a closed month. */
  canApprove: boolean;
};

export const timeEntryDateLimits = ({
  policy,
  canApprove,
}: TimeEntryDateLimitsOptions): TimeEntryDateLimits => ({
  editWindowDays: canApprove ? null : policy.timeEditWindowDays,
  lockedThrough: policy.timeLockedThroughMonth,
});

type PeriodLocked = { type: "period_locked"; lockedThrough: string };
type OutsideEditWindow = {
  type: "outside_edit_window";
  windowDays: number;
  /** The first day inside the window. */
  windowStart: string;
};

export type TimeEntryDateRefusal =
  | PeriodLocked
  | { type: "invalid_date" }
  | { type: "future_date" }
  | OutsideEditWindow;

const plainToday = (today: string) =>
  parsePlainDate(today) ??
  panic("Current date must be a normalized ISO calendar date");

export const timePeriodRefusal = (
  dateWorked: string,
  lockedThrough: string | null,
): PeriodLocked | null =>
  lockedThrough !== null && dateWorked <= lockedThrough
    ? { type: "period_locked", lockedThrough }
    : null;

type TimeEntryDateRefusalOptions = {
  dateWorked: string;
  /** The timekeeper's calendar day now. */
  today: string;
  limits: TimeEntryDateLimits;
};

/** Why time cannot be recorded on `dateWorked`; null when it can. */
export const timeEntryDateRefusal = ({
  dateWorked,
  today,
  limits: { editWindowDays, lockedThrough },
}: TimeEntryDateRefusalOptions): TimeEntryDateRefusal | null => {
  const workedDate = parsePlainDate(dateWorked);
  if (workedDate === null) {
    return { type: "invalid_date" };
  }
  const locked = timePeriodRefusal(dateWorked, lockedThrough);
  if (locked !== null) {
    return locked;
  }
  const todayDate = plainToday(today);
  if (Temporal.PlainDate.compare(workedDate, todayDate) > 0) {
    return { type: "future_date" };
  }
  if (
    editWindowDays !== null &&
    todayDate.since(workedDate).days > editWindowDays
  ) {
    return {
      type: "outside_edit_window",
      windowDays: editWindowDays,
      windowStart: todayDate.subtract({ days: editWindowDays }).toString(),
    };
  }
  return null;
};

export type TimeEntryDateFloor = {
  /** The first day that is still open. */
  earliestDate: string;
  /** What closes the days before it. */
  reason: PeriodLocked | OutsideEditWindow;
};

/**
 * The first open day under the limits, with the limit that sets it; null when
 * past days are not limited. Every day from it to `today` is accepted by
 * `timeEntryDateRefusal`, and every day before it refused.
 */
export const timeEntryDateFloor = ({
  today,
  limits: { editWindowDays, lockedThrough },
}: Omit<
  TimeEntryDateRefusalOptions,
  "dateWorked"
>): TimeEntryDateFloor | null => {
  const todayDate = plainToday(today);
  const afterLock =
    lockedThrough === null
      ? null
      : (
          parsePlainDate(lockedThrough) ??
          panic("Locked period must end on an ISO calendar date")
        )
          .add({ days: 1 })
          .toString();
  // A window reaching past the first ISO year limits nothing, and subtracting
  // it could leave the calendar's range.
  const windowStart =
    editWindowDays === null ||
    todayDate.since(Temporal.PlainDate.from("0001-01-01")).days <=
      editWindowDays
      ? null
      : todayDate.subtract({ days: editWindowDays }).toString();
  if (
    lockedThrough !== null &&
    afterLock !== null &&
    (windowStart === null || afterLock > windowStart)
  ) {
    return {
      earliestDate: afterLock,
      reason: { type: "period_locked", lockedThrough },
    };
  }
  return windowStart === null || editWindowDays === null
    ? null
    : {
        earliestDate: windowStart,
        reason: {
          type: "outside_edit_window",
          windowDays: editWindowDays,
          windowStart,
        },
      };
};
