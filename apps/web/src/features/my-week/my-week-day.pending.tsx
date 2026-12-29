import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { PencilIcon } from "@stll/ui/icons";
import { InlineSkeleton } from "@stll/ui/skeleton";

import { PendingDate } from "@/components/pending-text";

export const MY_WEEK_LONG_DAY = {
  weekday: "long",
  day: "numeric",
  month: "long",
  timeZone: "UTC",
} as const satisfies Intl.DateTimeFormatOptions;

export const TimeEntryRow = ({
  children,
  duration,
  action,
}: {
  children: ReactNode;
  duration: ReactNode;
  action?: ReactNode;
}) => (
  <li className="flex min-h-14 items-center gap-3 px-3 py-2">
    <div className="min-w-0 flex-1">{children}</div>
    <span className="shrink-0 text-sm tabular-nums">{duration}</span>
    {action}
  </li>
);

const TimeEntryRowSkeleton = () => (
  <TimeEntryRow
    duration={<FaceLabelPending className="w-10" />}
    action={
      <ButtonFace className="size-11" size="icon" variant="ghost">
        <PencilIcon className="size-4" />
      </ButtonFace>
    }
  >
    <div className="flex flex-col items-start">
      <div className="text-xs">
        <FaceLabelPending className="w-24" />
      </div>
      <div className="text-sm">
        <FaceLabelPending className="w-40 max-w-full" />
      </div>
      <div className="text-xs">
        <FaceLabelPending className="w-20" />
      </div>
    </div>
  </TimeEntryRow>
);

export const MyWeekDayShell = ({
  action,
  dateLabel,
  duration,
  children,
}: {
  /** Starts a timer or adds an entry to this day. */
  action: ReactNode;
  dateLabel: ReactNode;
  duration: ReactNode;
  children: ReactNode;
}) => (
  <section
    aria-labelledby="my-week-day-title"
    className="mx-auto flex w-full max-w-4xl flex-col gap-3 p-4"
  >
    <div className="flex min-h-8 items-center gap-3 max-sm:flex-wrap">
      <div className="me-auto flex min-w-0 flex-wrap items-baseline gap-x-3">
        <Heading level={2} variant="section" id="my-week-day-title">
          {dateLabel}
        </Heading>
        <span className="text-muted-foreground text-sm whitespace-nowrap tabular-nums">
          {duration}
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 sm:shrink-0">
        {action}
      </div>
    </div>
    {children}
  </section>
);

export const MyWeekEntryList = ({
  children,
  label,
  busy,
}: {
  children: ReactNode;
  label?: string;
  busy?: boolean;
}) => (
  <ul
    aria-busy={busy}
    aria-label={label}
    className="divide-y rounded-xl border"
  >
    {children}
  </ul>
);

export const MyWeekEntriesSkeleton = () => (
  <MyWeekEntryList busy>
    <TimeEntryRowSkeleton />
    <TimeEntryRowSkeleton />
    <TimeEntryRowSkeleton />
  </MyWeekEntryList>
);

export const MyWeekDaySkeleton = ({
  action,
  date,
}: {
  action: ReactNode;
  date?: string | undefined;
}) => (
  <MyWeekDayShell
    action={action}
    dateLabel={
      date === undefined ? (
        <FaceLabelPending className="w-32" />
      ) : (
        <PendingDate date={date} options={MY_WEEK_LONG_DAY} />
      )
    }
    duration={<FaceLabelPending className="w-10" />}
  >
    <MyWeekEntriesSkeleton />
  </MyWeekDayShell>
);

export const MyWeekTotalsSkeleton = () => (
  <InlineSkeleton className="inline-block h-2.5 w-32 align-middle" />
);
