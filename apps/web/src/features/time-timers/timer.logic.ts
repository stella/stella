import { panic } from "better-result";

import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";
import { Temporal } from "@stll/time";

import type { TranslationKey } from "@/i18n/types";
import type { WebApiRoutes } from "@/lib/api-contract";
import { APIError } from "@/lib/errors/api";

export type TimeTimer =
  WebApiRoutes["time-timers"]["get"]["response"][200]["items"][number];

export const elapsedTimerSeconds = (timer: TimeTimer, now: number) => {
  switch (timer.state) {
    case "paused":
      return timer.accumulatedSeconds;
    case "running": {
      if (timer.lastResumedAt === null) {
        return panic("Running timer has no resume timestamp");
      }
      return (
        timer.accumulatedSeconds +
        Math.max(
          0,
          Math.floor(
            (now -
              Temporal.Instant.from(timer.lastResumedAt).epochMilliseconds) /
              1000,
          ),
        )
      );
    }
    default:
      timer.state satisfies never;
      return panic("Unknown timer state");
  }
};

type FormatTimerSecondsOptions = {
  seconds: number;
  formatNumber: (value: number) => string;
  /** The hours alone, where the space is too narrow to pad them. */
  formatHours?: (value: number) => string;
};
export const formatTimerSeconds = ({
  seconds,
  formatNumber,
  formatHours = formatNumber,
}: FormatTimerSecondsOptions) =>
  [
    formatHours(Math.floor(seconds / 3600)),
    formatNumber(Math.floor((seconds % 3600) / 60)),
    formatNumber(seconds % 60),
  ].join(":");

export const runningTimer = (timers: TimeTimer[]) => {
  const running = timers.filter((timer) => timer.state === "running");
  return running
    .map((timer) => {
      if (timer.lastResumedAt === null) {
        return panic("Running timer has no resume timestamp");
      }
      return { timer, resumedAt: Temporal.Instant.from(timer.lastResumedAt) };
    })
    .toSorted((left, right) =>
      Temporal.Instant.compare(right.resumedAt, left.resumedAt),
    )
    .at(0)?.timer;
};

/**
 * The one timer the shell shows: the running one, or else the paused one that
 * changed last, which is the work a person most likely returns to.
 */
export const shownTimer = (timers: TimeTimer[]) =>
  runningTimer(timers) ??
  timers
    .toSorted((left, right) =>
      Temporal.Instant.compare(right.updatedAt, left.updatedAt),
    )
    .at(0);

/** Every refusal the API names after a timer. */
type TimerRefusalCode = Extract<
  ApiRefusalCode,
  `timer_${string}` | `time_timer_${string}`
>;

/** Time entry rules that confirming a timer can also meet. */
type TimerEntryRefusalCode = Extract<
  ApiRefusalCode,
  "narrative_required" | "time_period_locked"
>;

// `null` leaves a code to its general API message. Only the routes that end
// another member's timer send those codes, and no screen here calls them.
const TIMER_REFUSALS = {
  narrative_required: "billing.globalTimer.narrativeRequired",
  time_period_locked: "billing.globalTimer.periodLocked",
  timer_matter_required: "billing.matterRequired",
  timer_matter_inaccessible: "billing.globalTimer.matterInaccessible",
  timer_original_entry_inaccessible: "billing.globalTimer.matterInaccessible",
  timer_not_running: "billing.globalTimer.timerUnavailable",
  timer_completion_changed: "billing.globalTimer.timerUnavailable",
  time_timer_not_found: "billing.globalTimer.timerUnavailable",
  timer_original_entry_changed: "billing.globalTimer.originalEntryChanged",
  timer_admin_required: null,
  timer_owner_unavailable: null,
} as const satisfies Record<
  TimerRefusalCode | TimerEntryRefusalCode,
  TranslationKey | null
>;

const isTimerRefusal = (code: string): code is keyof typeof TIMER_REFUSALS =>
  Object.hasOwn(TIMER_REFUSALS, code);
export const timerErrorKey = (error: unknown) =>
  APIError.is(error) && error.code !== undefined && isTimerRefusal(error.code)
    ? TIMER_REFUSALS[error.code]
    : null;
