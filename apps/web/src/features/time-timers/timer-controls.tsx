import { useRef } from "react";

import { useInfiniteQuery } from "@tanstack/react-query";
import { TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import {
  ClockIcon,
  PauseIcon,
  PlayIcon,
  TriangleAlertIcon,
} from "@stll/ui/icons";
import { PopoverTrigger } from "@stll/ui/popover";
import { cn } from "@stll/ui/utils";

import { useSidebar, useSidebarLayout } from "@/components/sidebar";
import {
  useTimerCommandPending,
  useTimerMutation,
  useTimerToggle,
} from "@/features/time-timers/mutations";
import { timeTimersOptions } from "@/features/time-timers/queries";
import { TimerElapsed } from "@/features/time-timers/timer-elapsed";
import { TimerPopover } from "@/features/time-timers/timer-popover";
import {
  shownTimer,
  timerErrorKey,
  type TimeTimer,
} from "@/features/time-timers/timer.logic";
import { useTimerStart } from "@/features/time-timers/use-timer-start";
import { usePermissions } from "@/hooks/use-permissions";
import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";

class TimerSnapshotConflictError extends TaggedError(
  "TimerSnapshotConflictError",
)<{
  message: string;
  runningCount: number;
}> {}

const useMyTimers = () => {
  const user = useAuthenticatedUser();
  const { data, errorUpdateCount, isError } = useInfiniteQuery(
    timeTimersOptions(user.activeOrganizationId, user.id),
  );
  return {
    timers: data?.pages.flatMap((page) => page.items),
    /**
     * Reading the timers failed and none are known, which is not the same as
     * having none. It holds while a retry runs, so an open panel stays.
     */
    unread: data === undefined && (isError || errorUpdateCount > 0),
  };
};

const elapsedTone = (timer: TimeTimer) =>
  timer.state === "paused" ? "text-muted-foreground" : "text-foreground";

/** Pauses or resumes a timer in one press; the panel holds everything else. */
const TimerToggle = ({ timer }: { timer: TimeTimer }) => {
  const t = useTranslations();
  const toggle = useTimerToggle(useTimerMutation());
  const commandPending = useTimerCommandPending();
  const isRunning = timer.state === "running";
  const failedKey = isRunning
    ? "billing.failedToStopTimer"
    : "billing.failedToStartTimer";
  return (
    <Button
      aria-label={t(
        isRunning ? "billing.globalTimer.pause" : "billing.globalTimer.resume",
      )}
      disabled={commandPending}
      disabledReason={t("common.saving")}
      onClick={() =>
        toggle(timer, {
          onError: (error) => {
            notifyUserError(error, t(timerErrorKey(error) ?? failedKey));
          },
        })
      }
      size="icon-xs"
      variant="ghost"
    >
      {isRunning ? <PauseIcon /> : <PlayIcon />}
    </Button>
  );
};

/**
 * The timer in the sidebar's Timesheets row, beside the row's own link. With
 * no timer the open sidebar offers to start one and the rail shows nothing.
 * A timer takes a line of its own under the row, in both layouts, so the
 * entries below keep their place when the sidebar opens or closes.
 */
export const TimerNavControls = () => {
  const t = useTranslations();
  const { isMobile } = useSidebar();
  const layout = useSidebarLayout();
  const line = useRef<HTMLDivElement>(null);
  const { timers, unread } = useMyTimers();
  const start = useTimerStart();
  const canUpdate = usePermissions({ timeEntry: ["update"] });
  if (timers === undefined && !unread) {
    return null;
  }
  const timer = timers && shownTimer(timers);
  const isRail = layout === "rail";

  // Reading the timers failed: the panel says so and offers a retry.
  const isIdle = timer === undefined && !unread;
  const refusal = isIdle && start.type === "offered" ? start.refusal : null;
  const label = t(isIdle ? "billing.startTimer" : "billing.globalTimer.title");

  // An idle rail offers no start, and neither does a member without the right.
  const isOffered = !isIdle || (start.type === "offered" && !isRail);
  const staysAfterClose = isOffered && refusal === null;

  // One button in every state: an open panel follows its trigger, and would
  // replay its opening if starting a timer swapped the button under it.
  const trigger = (
    <PopoverTrigger
      disabled={refusal !== null}
      render={
        <Button
          aria-label={label}
          className={cn(
            !isIdle && !isRail && "me-auto",
            isIdle &&
              !isRail &&
              // Beside the row's name; a count or shortcut badge keeps the end.
              "absolute end-1 top-1 opacity-0 group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 group-has-data-[sidebar=menu-badge]/menu-item:end-7 data-popup-open:opacity-100 max-md:opacity-100 pointer-coarse:opacity-100",
          )}
          // The row's name gives way to an action at its end.
          data-sidebar={isIdle ? "menu-action" : undefined}
          disabled={refusal !== null}
          disabledReason={refusal}
          size={timer === undefined ? "icon-xs" : "xs"}
          tooltip={label}
          // The rail is narrower than a padded button around the time.
          variant={isRail && timer !== undefined ? "plain" : "ghost"}
        />
      }
    >
      {timer !== undefined && (
        <TimerElapsed
          className={cn(
            "tabular-nums",
            elapsedTone(timer),
            isRail
              ? "text-3xs hover:bg-sidebar-accent block rounded-md py-1"
              : "text-xs",
          )}
          hours={isRail ? "short" : "padded"}
          timer={timer}
        />
      )}
      {isIdle && <PlayIcon />}
      {unread && <TriangleAlertIcon />}
    </PopoverTrigger>
  );

  return (
    <TimerPopover
      align="start"
      anchor={line}
      opensAt={isIdle ? "start" : "list"}
      side={isMobile ? "bottom" : "inline-end"}
      focusOnClose={() =>
        staysAfterClose
          ? null
          : (line.current
              ?.closest('[data-sidebar="menu-item"]')
              ?.querySelector<HTMLElement>("a[href]") ?? null)
      }
    >
      {(open) => (
        <div
          className={cn(
            "flex items-center",
            (!isIdle || (isRail && open)) && "h-6",
            // The rail lends its padding: the time is wider than an icon.
            isRail ? "-mx-2 justify-center" : "ps-6 pe-1",
          )}
          ref={line}
        >
          {(isOffered || open) && trigger}
          {timer !== undefined && !isRail && canUpdate && (
            <TimerToggle timer={timer} />
          )}
        </div>
      )}
    </TimerPopover>
  );
};

export type TimerHeaderChipProps = {
  /** `reporting` draws nothing: the sidebar already shows the timer. */
  mode: "chip" | "reporting";
};

/**
 * Always mounted in the shell, so it also reports a snapshot that breaks the
 * one-running-timer rule. It draws the timer only where the sidebar is away.
 */
export const TimerHeaderChip = ({ mode }: TimerHeaderChipProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const place = useRef<HTMLSpanElement>(null);
  const { timers = [], unread } = useMyTimers();
  const runningCount = timers.filter(
    (timer) => timer.state === "running",
  ).length;
  useExternalSyncEffect(() => {
    if (runningCount > 1) {
      analytics.captureError(
        new TimerSnapshotConflictError({
          message: "Multiple running timers in paginated snapshot",
          runningCount,
        }),
        {
          fingerprintKey: "GlobalTimerContent:TimerSnapshotConflictError",
          scope: {
            type: "handler",
            handlerId: "GlobalTimerContent:TimerSnapshotConflictError",
          },
        },
      );
    }
  }, [analytics, runningCount]);
  const timer = shownTimer(timers);
  if (mode === "reporting") {
    return null;
  }
  const isShown = timer !== undefined || unread;
  return (
    // Outlives the chip, to find its neighbour once the chip has gone.
    <span className="contents" ref={place}>
      <TimerPopover
        focusOnClose={() =>
          isShown
            ? null
            : (place.current
                ?.closest("header")
                ?.querySelector<HTMLElement>('[data-sidebar="trigger"]') ??
              null)
        }
        opensAt="list"
      >
        {(open) =>
          (isShown || open) && (
            <PopoverTrigger
              render={
                <Button
                  aria-label={t("billing.globalTimer.title")}
                  size="sm"
                  tooltip={t("billing.globalTimer.title")}
                  variant="ghost"
                />
              }
            >
              {unread ? <TriangleAlertIcon /> : <ClockIcon />}
              {timer !== undefined && (
                <TimerElapsed
                  className={cn("text-sm tabular-nums", elapsedTone(timer))}
                  timer={timer}
                />
              )}
            </PopoverTrigger>
          )
        }
      </TimerPopover>
    </span>
  );
};

/** Starts a timer from the timesheet, beside logging time by hand. */
export const StartTimerButton = () => {
  const t = useTranslations("billing");
  const start = useTimerStart();
  const isOffered = start.type === "offered";
  const refusal = isOffered ? start.refusal : null;
  return (
    <TimerPopover opensAt="start">
      {(open) =>
        (isOffered || open) && (
          <PopoverTrigger
            disabled={refusal !== null}
            render={
              <Button
                disabled={refusal !== null}
                disabledReason={refusal}
                size="sm"
                variant="outline"
              />
            }
          >
            <PlayIcon />
            {t("startTimer")}
          </PopoverTrigger>
        )
      }
    </TimerPopover>
  );
};
