import { useNow } from "use-intl";

import {
  elapsedTimerSeconds,
  formatTimerSeconds,
} from "@/features/time-timers/timer.logic";
import type { TimeTimer } from "@/features/time-timers/timer.logic";
import { useFormatter } from "@/i18n/formatting-context";

type TimerElapsedProps = {
  className: string;
  /** `short` leaves the hours unpadded, for the sidebar's rail. */
  hours?: "padded" | "short";
  timer: TimeTimer;
};

/**
 * A timer's elapsed time. The one-second clock lives here, not in the control
 * around it, so it ticks only while something shows a timer and only for a
 * running one: an idle shell never re-renders.
 */
export const TimerElapsed = ({
  className,
  hours = "padded",
  timer,
}: TimerElapsedProps) => {
  const format = useFormatter();
  const now = useNow(
    timer.state === "running" ? { updateInterval: 1000 } : {},
  ).getTime();
  const formatDigits = (minimumIntegerDigits: number) => (value: number) =>
    format.number(value, { minimumIntegerDigits, useGrouping: false });
  return (
    <bdi className={className}>
      {formatTimerSeconds({
        seconds: elapsedTimerSeconds(timer, now),
        formatNumber: formatDigits(2),
        formatHours: formatDigits(hours === "short" ? 1 : 2),
      })}
    </bdi>
  );
};
